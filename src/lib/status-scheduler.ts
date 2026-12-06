import { statusRefetchDelay } from "./bounties";
import type { StatusClass } from "./faction";

type Entry<T> = {
  value?: T | undefined;
  checkedAt: number;
  nextCheckAt: number;
  failed: boolean;
};

export type PlayerSnapshot<T> = {
  values: Record<number, T>;
  failed: number[];
  checking: number[];
};

export type StatusSnapshot = PlayerSnapshot<StatusClass>;

type Options<T> = {
  fetch: (playerId: number) => Promise<T>;
  /** Milliseconds until a player is due again, from what their last check returned. */
  refetchDelay: (value: T | undefined, refreshInterval: number, now: number) => number;
  /** A value that says nothing any more, such as a hospital stay that has ended. */
  hasExpired?: (value: T, now: number) => boolean;
  /** Resolves once the next request may be sent, e.g. a rate-limit throttle. */
  acquire: () => Promise<void>;
  refreshInterval: number;
  concurrency?: number;
  now?: () => number;
};

const IDLE_POLL = 5_000;

/**
 * Keeps something per player fresh within the rate limit, such as their status or their
 * bounties. Priority players (the page on screen)
 * are always checked first. In the background, players never checked come first (in
 * `order`), then whoever is most overdue, so every player is eventually rechecked instead
 * of the top of the list hogging the budget. Each player is due again when `refetchDelay`
 * says so.
 */
export class PlayerScheduler<T> {
  private entries = new Map<number, Entry<T>>();
  private inFlight = new Set<number>();
  private priority: number[] = [];
  private order: number[] = [];
  private listeners = new Set<() => void>();
  private sleepers = new Set<() => void>();
  // Bumped on every start/stop, so workers from an earlier start exit.
  private generation = 0;
  private running = false;
  private version = 0;
  private readonly concurrency: number;
  private readonly now: () => number;

  constructor(private options: Options<T>) {
    this.concurrency = options.concurrency ?? 2;
    this.now = options.now ?? Date.now;
  }

  setTargets(priority: number[], order: number[]) {
    this.priority = priority;
    this.order = order;
    this.wakeAll();
  }

  setRefreshInterval(refreshInterval: number) {
    if (refreshInterval === this.options.refreshInterval) return;
    this.options.refreshInterval = refreshInterval;
    // Reschedule from each player's last check, so a shorter interval applies right away.
    for (const entry of this.entries.values()) {
      if (entry.nextCheckAt === 0) continue;
      entry.nextCheckAt =
        entry.checkedAt +
        (entry.failed
          ? refreshInterval
          : this.options.refetchDelay(entry.value, refreshInterval, entry.checkedAt));
    }
    this.wakeAll();
  }

  /** Marks every known player as due, so they are all checked again. */
  refreshAll() {
    for (const entry of this.entries.values()) entry.nextCheckAt = 0;
    this.wakeAll();
  }

  /** Marks the given players as due, so they are checked again next. */
  refresh(playerIds: ReadonlyArray<number>) {
    for (const playerId of playerIds) {
      const entry = this.entries.get(playerId);
      if (entry) entry.nextCheckAt = 0;
    }
    this.wakeAll();
  }

  get(playerId: number): T | undefined {
    const value = this.entries.get(playerId)?.value;
    if (value !== undefined && this.options.hasExpired?.(value, this.now())) return undefined;
    return value;
  }

  hasFailed(playerId: number) {
    return this.entries.get(playerId)?.failed ?? false;
  }

  isChecking(playerId: number) {
    return this.inFlight.has(playerId);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getVersion = () => this.version;

  /** Every value known so far, which checks failed, and which are running now. */
  snapshot(): PlayerSnapshot<T> {
    const values: Record<number, T> = {};
    const failed: number[] = [];
    for (const [playerId, entry] of this.entries) {
      if (entry.value !== undefined) values[playerId] = entry.value;
      if (entry.failed) failed.push(playerId);
    }
    return { values, failed, checking: [...this.inFlight] };
  }

  /** The next player to check: due priority players first, then the background. */
  next(): number | undefined {
    const now = this.now();
    return this.mostOverdue(this.priority, now) ?? this.mostOverdue(this.order, now);
  }

  // Never-checked players first (in list order), then the earliest due.
  private mostOverdue(ids: number[], now: number): number | undefined {
    let best: number | undefined;
    let bestDue = Infinity;
    for (const id of ids) {
      if (this.inFlight.has(id)) continue;
      const due = this.entries.get(id)?.nextCheckAt ?? -Infinity;
      if (due <= now && due < bestDue) {
        best = id;
        bestDue = due;
      }
    }
    return best;
  }

  /** Milliseconds until the next player is due, capped at `max`. */
  private untilNextDue(max: number) {
    const now = this.now();
    let wait = max;
    for (const ids of [this.priority, this.order]) {
      for (const id of ids) {
        if (this.inFlight.has(id)) continue;
        const due = this.entries.get(id)?.nextCheckAt ?? 0;
        wait = Math.min(wait, Math.max(0, due - now));
      }
    }
    return wait;
  }

  start() {
    if (this.running) return;
    this.running = true;
    const generation = ++this.generation;
    for (let i = 0; i < this.concurrency; i++) void this.work(generation);
  }

  stop() {
    this.running = false;
    this.generation++;
    this.wakeAll();
  }

  private async work(generation: number) {
    // A slot taken when another worker grabbed the last due player is kept for the next one.
    let holdingSlot = false;
    while (generation === this.generation) {
      if (isPageHidden()) {
        await this.sleep(IDLE_POLL);
        continue;
      }
      if (this.next() === undefined) {
        await this.sleep(Math.max(100, this.untilNextDue(IDLE_POLL)));
        continue;
      }
      if (!holdingSlot) await this.options.acquire();
      holdingSlot = true;
      // Pick again: the page may have changed while waiting for the rate limit.
      const playerId = this.next();
      if (generation !== this.generation || playerId === undefined) continue;
      holdingSlot = false;
      await this.check(playerId);
    }
  }

  async check(playerId: number) {
    this.inFlight.add(playerId);
    this.emit();
    const entry = this.entries.get(playerId);
    try {
      const value = await this.options.fetch(playerId);
      const checkedAt = this.now();
      this.entries.set(playerId, {
        value,
        failed: false,
        checkedAt,
        nextCheckAt:
          checkedAt + this.options.refetchDelay(value, this.options.refreshInterval, checkedAt),
      });
    } catch {
      const checkedAt = this.now();
      this.entries.set(playerId, {
        value: entry?.value,
        failed: true,
        checkedAt,
        nextCheckAt: checkedAt + this.options.refreshInterval,
      });
    } finally {
      this.inFlight.delete(playerId);
      this.emit();
    }
  }

  private wakeAll() {
    for (const wake of this.sleepers) wake();
  }

  private sleep(ms: number) {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.sleepers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.sleepers.add(done);
    });
  }

  private emit() {
    this.version++;
    for (const listener of this.listeners) listener();
  }
}

type StatusOptions = Omit<Options<StatusClass>, "fetch" | "refetchDelay" | "hasExpired"> & {
  fetchStatus: (playerId: number) => Promise<StatusClass>;
};

/**
 * Keeps player statuses fresh. Hospital and jail stays are checked when they end, and are
 * forgotten once they have.
 */
export class StatusScheduler extends PlayerScheduler<StatusClass> {
  constructor({ fetchStatus, ...options }: StatusOptions) {
    super({
      ...options,
      fetch: fetchStatus,
      refetchDelay: statusRefetchDelay,
      hasExpired: (status, now) => status.until > 0 && status.until * 1000 <= now,
    });
  }

  getStatus(playerId: number): StatusClass | undefined {
    return this.get(playerId);
  }
}

const isPageHidden = () => typeof document !== "undefined" && document.hidden;
