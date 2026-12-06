import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { TooltipProvider } from "@effect/ui-kit";
import { Html, HtmlSubscription } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import type { AsyncResult } from "effect/reactivity";
import { Crosshair, Eye, LoaderCircle, RotateCw } from "lucide";
import { type Column, DataTable, type RowGrouping, SortState } from "@/components/data-table";
import { Icon } from "@/components/ui/icon";
import {
  Button,
  buttonClass,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/primitives";
import { Tip } from "@/components/ui/tip";
import { ActivityDot, type FactionMember, StatusPill } from "@/components/war-room/roster";
import { Opaque } from "@/domain/schema";
import { Settings } from "@/domain/Settings";
import type { Bounty } from "@/lib/bounties";
import { getMemberBountyScheduler } from "@/lib/bounty-statuses";
import {
  activeBounties,
  bountyTotal,
  type Cover,
  COVER_ORDER,
  coverOf,
  type Enemy,
  enemyOf,
  hospitalReason,
  needsBountyCheck,
} from "@/lib/faction-health";
import { placeBountyLink, playerProfileLink } from "@/lib/links";
import { dataOf, errorOf, isPending } from "@/lib/result";
import type { PlayerSnapshot } from "@/lib/status-scheduler";
import { formatSpan } from "@/lib/status";
import { cn } from "@/lib/utils";
import { RefreshFactions } from "@/queries/refresh";
import { type FactionSnapshot, GetEnemyFaction, GetOurFaction } from "@/queries/torn";

/** How often the bounties on a member who can be hit are checked again. */
const BOUNTY_CHECK_INTERVAL = 60_000;

type BountySnapshot = PlayerSnapshot<Bounty[]>;
const EMPTY_SNAPSHOT: BountySnapshot = { values: {}, failed: [], checking: [] };

export const FactionHealthPageMessage = UiSchema.TaggedEnum({
  Ticked: { now: Schema.Number },
  ChangedBounties: { snapshot: Opaque<BountySnapshot>() },
  ChangedFaction: {},
  ClickedSort: { sort: SortState },
  ClickedRefresh: {},
  FocusedWindow: {},
});
type FactionHealthPageMessage = typeof FactionHealthPageMessage.Type;
type H = Html.H<FactionHealthPageMessage>;

const FactionHealthPageModel = Schema.Struct({
  now: Schema.Number,
  snapshot: Opaque<BountySnapshot>(),
  sort: SortState,
});
type FactionHealthPageModel = typeof FactionHealthPageModel.Type;

const keyOf = (settings: Settings) => settings.publicKey ?? "";
const nowSeconds = () => Math.floor(Date.now() / 1000);

const SteerBountyChecks = Command.make(
  "SteerBountyChecks",
  {
    args: {
      key: Schema.String,
      priority: Schema.Array(Schema.Number),
      order: Schema.Array(Schema.Number),
    },
  },
  ({ key, priority, order }) =>
    Effect.sync(() =>
      getMemberBountyScheduler(key, BOUNTY_CHECK_INTERVAL).setTargets([...priority], [...order]),
    ).pipe(Effect.as(Component.noop)),
);

const RecheckBounties = Command.make(
  "RecheckBounties",
  { args: { key: Schema.String, ids: Schema.Array(Schema.Number) } },
  ({ key, ids }) =>
    Effect.sync(() => getMemberBountyScheduler(key, BOUNTY_CHECK_INTERVAL).refresh(ids)).pipe(
      Effect.as(Component.noop),
    ),
);

/** Runs the bounty checks while the page is open, reporting what they learn. */
const watchBounties = (key: string) =>
  Stream.callback<BountySnapshot>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const scheduler = getMemberBountyScheduler(key, BOUNTY_CHECK_INTERVAL);
        const unsubscribe = scheduler.subscribe(() =>
          Queue.offerUnsafe(queue, scheduler.snapshot()),
        );
        scheduler.start();
        Queue.offerUnsafe(queue, scheduler.snapshot());
        return () => {
          unsubscribe();
          scheduler.stop();
        };
      }),
      (release) => Effect.sync(release),
    ),
  );

type Row = FactionMember & {
  readonly cover: Cover;
  /** Claimable bounties, once checked. */
  readonly bounties: Bounty[] | undefined;
  readonly checking: boolean;
  readonly failed: boolean;
};

/** Our faction, and the enemy's members when an enemy is set in the war room. */
type Factions = {
  readonly ours: FactionSnapshot | undefined;
  readonly enemy: Enemy | undefined;
};

const factionsOf = (queries: {
  readonly ourFaction: AsyncResult.AsyncResult<FactionSnapshot, string>;
  readonly enemyFaction: AsyncResult.AsyncResult<FactionSnapshot, string>;
}): Factions => {
  const enemy = dataOf(queries.enemyFaction);
  return {
    ours: dataOf(queries.ourFaction),
    enemy: enemy ? enemyOf(enemy.faction.members) : undefined,
  };
};

const rowsOf = ({ ours, enemy }: Factions, snapshot: BountySnapshot, now: number): Row[] =>
  Object.entries(ours?.faction.members ?? {}).map(([key, member]) => {
    const id = Number(key);
    const known = snapshot.values[id];
    const bounties = known && activeBounties(known, now);
    return {
      ...member,
      id,
      cover: coverOf(member.status, bounties, now, enemy),
      bounties,
      checking: snapshot.checking.includes(id),
      failed: snapshot.failed.includes(id),
    };
  });

// Members who can be hit are checked first; those about to leave hospital follow.
const steer = (settings: Settings, factions: Factions, now: number) => {
  const rows = rowsOf(factions, EMPTY_SNAPSHOT, now);
  return SteerBountyChecks.make({
    key: keyOf(settings),
    priority: rows
      .filter((row) => row.cover !== "leaving" && needsBountyCheck(row.cover))
      .map((row) => row.id),
    order: rows.filter((row) => needsBountyCheck(row.cover)).map((row) => row.id),
  });
};

const FactionHealthPageDef = Html.component({
  name: "FactionHealthPage",
  props: Schema.Struct({ settings: Settings }),
  model: FactionHealthPageModel,
  message: FactionHealthPageMessage,
  restore: (model): FactionHealthPageModel => ({ ...model, snapshot: EMPTY_SNAPSHOT }),
  queries: {
    ourFaction: {
      query: GetOurFaction,
      args: ({ props }) => ({ key: keyOf(props.settings) }),
      onChange: () => FactionHealthPageMessage.ChangedFaction(),
    },
    // Shared with the war room: tells who among our hospitalized the enemy put there.
    enemyFaction: {
      query: GetEnemyFaction,
      args: ({ props }) =>
        props.settings.enemyFactionId
          ? { key: keyOf(props.settings), factionId: props.settings.enemyFactionId }
          : undefined,
      onChange: () => FactionHealthPageMessage.ChangedFaction(),
    },
  },
});

const formatMoney = (amount: number) => `$${amount.toLocaleString()}`;

const BountyCell = (h: H, row: Row, now: number) => {
  if (!row.bounties) {
    if (row.checking)
      return h.span
        .class("inline-flex items-center gap-1.5 text-muted-foreground")
        .children(Icon(h, LoaderCircle, { class: "size-3 animate-spin" }), "Checking");
    if (row.failed)
      return Tip(h, {
        key: `bounty-${row.id}`,
        props: { class: "border-b border-dotted border-destructive/50 text-destructive" },
        slots: {
          trigger: "Couldn't check",
          content: "Torn didn't answer. It's tried again within a minute.",
        },
      });
    return h.span.class("text-muted-foreground").children("–");
  }
  if (row.bounties.length === 0)
    return h.span
      .class(
        cn(row.cover === "exposed" ? "font-semibold text-destructive" : "text-muted-foreground"),
      )
      .children("None");
  const { reward, count } = bountyTotal(row.bounties);
  const expiresIn = Math.min(...row.bounties.map((bounty) => bounty.valid_until || Infinity)) - now;
  return Tip(h, {
    key: `bounty-${row.id}`,
    props: {
      class:
        "inline-flex items-baseline gap-1.5 border-b border-dotted border-muted-foreground/50 tabular-nums",
      label: `${formatMoney(reward)} in bounties on ${row.name}`,
    },
    slots: {
      trigger: [
        h.span.class("font-medium").children(formatMoney(reward)),
        count > 1 && h.span.class("text-muted-foreground").children(`×${count}`),
        // Only worth a glance once it is close to running out.
        Number.isFinite(expiresIn) &&
          expiresIn < 24 * 3600 &&
          h.span
            .class("hidden text-muted-foreground sm:inline")
            .children(`ends in ${formatSpan(expiresIn)}`),
      ],
      content: h.ul.class("flex flex-col gap-0.5 text-left").children(
        row.bounties.map((bounty, index) =>
          h.li
            .key(String(index))
            .class("whitespace-nowrap tabular-nums")
            .children(
              [
                `${formatMoney(bounty.reward)}${bounty.quantity > 1 ? ` ×${bounty.quantity}` : ""}`,
                bounty.is_anonymous ? "anonymous" : bounty.lister_name,
                bounty.reason,
              ]
                .filter(Boolean)
                .join(" · "),
            ),
        ),
      ),
    },
  });
};

const ActionsCell = (h: H, row: Row) =>
  h.div.class("flex items-center justify-end gap-1").children(
    h.a
      .attrs({
        href: placeBountyLink(row.id),
        target: "_blank",
        rel: "noopener noreferrer",
        "aria-label": `Place a bounty on ${row.name}`,
      })
      .class(
        buttonClass({
          variant: row.cover === "exposed" ? "default" : "outline",
          size: "sm",
          class: "h-7 px-2 text-xs font-semibold sm:px-2.5",
        }),
      )
      .children(
        Icon(h, Crosshair, { class: "size-3.5" }),
        h.span.class("hidden sm:inline").children("Bounty"),
      ),
    h.a
      .attrs({
        href: playerProfileLink(row.id),
        target: "_blank",
        rel: "noopener noreferrer",
        "aria-label": `View ${row.name}'s profile`,
        title: "View profile",
      })
      .class(buttonClass({ variant: "ghost", size: "icon-sm", class: "size-7" }))
      .children(Icon(h, Eye, { class: "size-3.5" })),
  );

/** How long since the member last did anything, counted live from Torn's timestamp. */
const LastAction = (h: H, row: Row, now: number, className?: string) => {
  const { status, timestamp } = row.last_action;
  const ago = now - timestamp;
  return h.span
    .class(
      cn(
        "tabular-nums whitespace-nowrap",
        status === "Online"
          ? "text-emerald-600 dark:text-emerald-400"
          : status === "Idle"
            ? "text-foreground"
            : "text-muted-foreground",
        className,
      ),
    )
    .attr("title", `${status}, last action ${new Date(timestamp * 1000).toLocaleString()}`)
    .children(status === "Online" || ago < 60 ? status : `${status} · ${formatSpan(ago)} ago`);
};

const compareStatus = (a: Row, b: Row) => {
  // Hospital stays ending soonest first; everything else keeps its name order.
  const untilA = a.status.state === "Hospital" ? a.status.until : Number.POSITIVE_INFINITY;
  const untilB = b.status.state === "Hospital" ? b.status.until : Number.POSITIVE_INFINITY;
  if (untilA !== untilB) return untilA < untilB ? -1 : 1;
  return a.status.state.localeCompare(b.status.state);
};

const columnsOf = (
  now: number,
  travel: FactionSnapshot["travel"],
): Column<Row, FactionHealthPageMessage>[] => [
  {
    id: "name",
    header: "Name",
    compare: (a, b) => a.name.localeCompare(b.name),
    className: "md:w-[22%] pl-2.5",
    cell: (h, row) =>
      h.div.class("flex items-start gap-1.5").children(
        h.span.class("flex h-5 items-center").children(ActivityDot(h, row)),
        h.div.class("flex min-w-0 flex-col").children(
          h.a
            .attrs({
              href: playerProfileLink(row.id),
              target: "_blank",
              rel: "noopener noreferrer",
            })
            .class("truncate text-sm font-medium hover:underline")
            .children(row.name),
          // The last action column is hidden on phones; keep it under the name there.
          LastAction(h, row, now, "text-[11px] sm:hidden"),
        ),
      ),
  },
  {
    id: "level",
    header: "Level",
    align: "end",
    compare: (a, b) => a.level - b.level,
    className: "hidden sm:table-cell md:w-[7%] text-right",
    cell: (h, row) =>
      h.span.class("text-muted-foreground tabular-nums").children(String(row.level)),
  },
  {
    id: "lastAction",
    header: "Last action",
    // Most recently active first.
    compare: (a, b) => b.last_action.timestamp - a.last_action.timestamp,
    className: "hidden sm:table-cell md:w-[14%] md:pl-7!",
    cell: (h, row) => LastAction(h, row, now, "text-xs"),
  },
  {
    id: "status",
    header: "Status",
    compare: compareStatus,
    className: "md:w-[22%]",
    cell: (h, row) => {
      const reason = hospitalReason(row.status);
      return h.div
        .class("flex flex-col items-start gap-0.5")
        .children(
          StatusPill(h, row, { now, travel }),
          reason &&
            h.span
              .class("max-w-64 text-[11px] leading-snug whitespace-normal text-muted-foreground")
              .children(reason),
        );
    },
  },
  {
    id: "bounty",
    header: "Bounty",
    hint: "Bounties listed on the member that a hunter can still claim.",
    compare: (a, b) => bountyTotal(a.bounties ?? []).reward - bountyTotal(b.bounties ?? []).reward,
    className: "md:w-[18%]",
    cell: (h, row) => BountyCell(h, row, now),
  },
  {
    id: "actions",
    header: (h) => h.span.class("sr-only").children("Actions"),
    className: "w-px pr-3 md:w-[10rem]",
    cell: ActionsCell,
  },
];

const GROUP_LABELS: Record<Cover, string> = {
  exposed: "Out, no bounty",
  unchecked: "Out, checking bounties",
  bountied: "Out, bounty listed",
  leaving: "Leaving hospital soon",
  hit: "Hit by the enemy",
  turtling: "Turtling",
};

const GROUP_TEXT: Record<Cover, string> = {
  exposed: "text-destructive",
  unchecked: "text-foreground",
  bountied: "text-foreground",
  leaving: "text-foreground",
  hit: "text-foreground",
  turtling: "text-muted-foreground",
};

const grouping: RowGrouping<Row, FactionHealthPageMessage> = {
  groupOrder: COVER_ORDER,
  groupOf: (row) => row.cover,
  header: (h, group, rows) =>
    h.span
      .class(cn("flex items-baseline gap-2", GROUP_TEXT[group as Cover]))
      .children(
        GROUP_LABELS[group as Cover],
        h.span
          .class("text-xs font-normal tabular-nums text-muted-foreground")
          .children(String(rows.length)),
      ),
};

const Stat = (h: H, label: string, value: number, note?: string | false, alert = false) =>
  h.div
    .class(
      cn(
        "flex flex-col rounded-lg border bg-card px-3 py-2",
        alert && "border-destructive/40 bg-destructive/10",
      ),
    )
    .children(
      h.span
        .class(cn("text-xl font-semibold tabular-nums", alert && "text-destructive"))
        .children(String(value)),
      h.span.class("text-xs text-muted-foreground").children(label),
      note && h.span.class("text-[11px] text-muted-foreground tabular-nums").children(note),
    );

export const FactionHealthPage = FactionHealthPageDef.make({
  init: () => ({
    now: nowSeconds(),
    snapshot: EMPTY_SNAPSHOT,
    sort: { id: "status", desc: false },
  }),
  update: {
    Ticked: ($, { now }) => $.evolve({ now }),
    ChangedBounties: ($, { snapshot }) => $.evolve({ snapshot }),
    ChangedFaction: ($) => $.run(steer($.props.settings, factionsOf($.queries), $.model.now)),
    ClickedSort: ($, { sort }) => $.evolve({ sort }),
    ClickedRefresh: ($) => {
      const rows = rowsOf(factionsOf($.queries), $.model.snapshot, $.model.now);
      const ids = rows.filter((row) => needsBountyCheck(row.cover)).map((row) => row.id);
      return $.run(RecheckBounties.make({ key: keyOf($.props.settings), ids })).run(
        RefreshFactions.make(),
      );
    },
    // Back from placing a bounty in another tab: look again at who still has none.
    FocusedWindow: ($) => {
      const rows = rowsOf(factionsOf($.queries), $.model.snapshot, $.model.now);
      const ids = rows.filter((row) => row.cover === "exposed").map((row) => row.id);
      return $.run(RecheckBounties.make({ key: keyOf($.props.settings), ids })).run(
        RefreshFactions.make(),
      );
    },
  },
  subscriptions: ({ props }) => [
    Subscription.make(
      "clock",
      Stream.tick("1 second").pipe(
        Stream.map(() => FactionHealthPageMessage.Ticked({ now: nowSeconds() })),
      ),
    ),
    Boolean(props.settings.publicKey) &&
      Subscription.make("memberBounties", [keyOf(props.settings)], ([key]) =>
        watchBounties(String(key)).pipe(
          Stream.map((snapshot) => FactionHealthPageMessage.ChangedBounties({ snapshot })),
        ),
      ),
    HtmlSubscription.onWindow("focus", FactionHealthPageMessage.FocusedWindow()),
  ],
  view: (h, model) => {
    const { settings } = h.props;
    const factions = factionsOf(h.queries);
    const faction = factions.ours;
    const rows = rowsOf(factions, model.snapshot, model.now);
    const count = (cover: Cover) => rows.filter((row) => row.cover === cover).length;
    const error = errorOf(h.queries.ourFaction);
    // Background rechecks run every few seconds; a spinner for them would never rest.
    const busy = isPending(h.queries.ourFaction) || count("unchecked") > 0;

    const header = h.div.class("flex items-start gap-2").children(
      Button(h, { variant: "outline", size: "icon-sm" })
        .attr("aria-label", "Refresh faction and bounties")
        .on("click", FactionHealthPageMessage.ClickedRefresh())
        .children(Icon(h, RotateCw, { class: "size-4" })),
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.h1
            .class("flex items-center gap-2 text-sm font-bold")
            .children(
              "Faction health",
              faction &&
                h.span.class("font-normal text-muted-foreground").children(faction.faction.name),
              busy &&
                Icon(h, LoaderCircle, { class: "size-3.5 animate-spin text-muted-foreground" }),
            ),
          h.p
            .class("text-xs text-muted-foreground")
            .children("Who can be hit, and who still needs a bounty. Rechecked every minute."),
        ),
    );

    // One tile per group, so they add up to the faction.
    const stats = h.div
      .class("grid grid-cols-3 gap-2 sm:grid-cols-5")
      .children(
        Stat(h, "Turtling", count("turtling")),
        Stat(
          h,
          "Hit by the enemy",
          count("hit"),
          !settings.enemyFactionId && "Set an enemy in the war room",
        ),
        Stat(h, "Leaving hospital in 20m", count("leaving")),
        Stat(h, "Out, bounty listed", count("bountied")),
        Stat(h, "Out, no bounty", count("exposed"), false, count("exposed") > 0),
      );

    return h.main
      .class("mx-auto flex w-full max-w-[1100px] flex-col gap-3 px-3 py-3 sm:px-6 sm:py-4")
      .children(
        header,
        isPending(h.queries.ourFaction)
          ? h.div
              .class("flex items-center justify-center gap-2 p-8 text-sm text-muted-foreground")
              .children(Icon(h, LoaderCircle, { class: "size-4 animate-spin" }), "Loading faction…")
          : !faction
            ? Empty(h).children(
                EmptyHeader(h).children(
                  EmptyTitle(h).children("No faction data"),
                  EmptyDescription(h).children(
                    error ?? "Your faction could not be loaded. Check your API key in settings.",
                  ),
                ),
              )
            : h.div.class("flex flex-col gap-3").children(
                stats,
                error &&
                  h.p
                    .class("text-xs text-destructive")
                    .children(`Couldn't refresh the faction: ${error}`),
                TooltipProvider(h, {
                  props: {},
                  view: () =>
                    DataTable(h, {
                      columns: columnsOf(model.now, faction.travel),
                      rows,
                      rowId: (row) => String(row.id),
                      sort: model.sort,
                      onSort: (sort) => FactionHealthPageMessage.ClickedSort({ sort }),
                      grouping,
                    }),
                }),
              ),
      );
  },
});
