import { decodeHTML } from "entities";
import type { Bounty } from "./bounties";
import type { StatusClass } from "./faction";

// Turtling: a faction keeps its members out of reach (in hospital, flying, in jail) so the
// enemy has no one to hit. A member who is out can be put back with a bounty on them.

/** A hospital release this close is worth a bounty ahead of time. */
export const LEAVING_SOON_SECONDS = 20 * 60;

/**
 * Where a member stands, most urgent first:
 * - `exposed`: can be hit and has no bounty listed.
 * - `unchecked`: can be hit, and their bounties are not known yet.
 * - `bountied`: can be hit, with a bounty waiting for a hunter.
 * - `leaving`: in hospital, out within `LEAVING_SOON_SECONDS`.
 * - `hit`: in hospital because the enemy put them there, which is not turtling.
 * - `turtling`: out of reach (hospital, traveling, abroad, jail).
 */
export type Cover = "exposed" | "unchecked" | "bountied" | "leaving" | "hit" | "turtling";

export const COVER_ORDER: ReadonlyArray<Cover> = [
  "exposed",
  "unchecked",
  "bountied",
  "leaving",
  "hit",
  "turtling",
];

/** The enemy faction's members, to tell who put one of ours in hospital. */
export type Enemy = {
  readonly ids: ReadonlySet<number>;
  /** Lower-cased, for reasons that name the attacker without linking them. */
  readonly names: ReadonlySet<string>;
};

export const enemyOf = (members: Readonly<Record<string, { name: string }>> | undefined): Enemy => {
  const entries = Object.entries(members ?? {});
  return {
    ids: new Set(entries.map(([id]) => Number(id))),
    names: new Set(entries.map(([, member]) => member.name.toLowerCase())),
  };
};

/**
 * Whether the enemy put the member in hospital. Torn links the attacker's profile in the
 * reason ("Attacked by <a href=...XID=1>Name</a>"); an anonymous attack ("Attacked by
 * someone") can't be told apart from a bounty hunter, so it doesn't count.
 */
export const hitByEnemy = (status: StatusClass, enemy: Enemy | undefined): boolean => {
  if (!enemy || status.state !== "Hospital" || !status.details) return false;
  const id = /XID=(\d+)/.exec(status.details)?.[1];
  if (id) return enemy.ids.has(Number(id));
  const name = /\bby\s+(\S+)$/i.exec(hospitalReason(status) ?? "")?.[1];
  return name !== undefined && enemy.names.has(name.toLowerCase());
};

/**
 * Only members at home in Torn can be hit. Sitting abroad counts as turtling: enemies
 * rarely fly out to hit someone.
 */
export const isHittable = (status: StatusClass, nowSeconds: number): boolean =>
  status.state === "Okay" ||
  // A hospital or jail stay that has ended, before the faction list catches up.
  (status.until > 0 && status.until <= nowSeconds);

/** The bounties that can still be claimed. */
export const activeBounties = (bounties: ReadonlyArray<Bounty>, nowSeconds: number): Bounty[] =>
  bounties.filter((bounty) => !bounty.valid_until || bounty.valid_until > nowSeconds);

export const coverOf = (
  status: StatusClass,
  bounties: ReadonlyArray<Bounty> | undefined,
  nowSeconds: number,
  enemy?: Enemy,
): Cover => {
  if (isHittable(status, nowSeconds)) {
    if (!bounties) return "unchecked";
    return activeBounties(bounties, nowSeconds).length > 0 ? "bountied" : "exposed";
  }
  if (status.state === "Hospital" && status.until - nowSeconds <= LEAVING_SOON_SECONDS) {
    return "leaving";
  }
  if (hitByEnemy(status, enemy)) return "hit";
  return "turtling";
};

/**
 * Whose bounties are worth checking: everyone who can be hit, or soon can. A long stay
 * from an enemy hit is checked once it is about to end, like any other.
 */
export const needsBountyCheck = (cover: Cover): boolean => cover !== "turtling" && cover !== "hit";

/** The total reward on offer and how many bounties make it up. */
export const bountyTotal = (bounties: ReadonlyArray<Bounty>) => ({
  reward: bounties.reduce((sum, bounty) => sum + bounty.reward * bounty.quantity, 0),
  count: bounties.reduce((sum, bounty) => sum + bounty.quantity, 0),
});

/**
 * Why a member is in hospital, as Torn words it ("Hospitalized by X", an overdose, a
 * medical item gone wrong), without the links Torn wraps names in.
 */
export const hospitalReason = (status: StatusClass): string | null => {
  if (status.state !== "Hospital" || !status.details) return null;
  const text = decodeHTML(status.details.replace(/<[^>]*>/g, ""))
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
};
