import { describe, expect, it } from "vite-plus/test";
import type { Bounty } from "./bounties";
import type { StatusClass } from "./faction";
import {
  activeBounties,
  bountyTotal,
  coverOf,
  enemyOf,
  hospitalReason,
  LEAVING_SOON_SECONDS,
} from "./faction-health";

const NOW = 1_700_000_000;

const status = (state: string, until = 0): StatusClass => ({
  state: state as StatusClass["state"],
  description: state,
  details: "",
  color: "green",
  until,
});

const bounty = (reward: number, validUntil = NOW + 3600, quantity = 1): Bounty => ({
  target_id: 1,
  target_name: "Member",
  target_level: 50,
  lister_id: 2,
  lister_name: "Lister",
  reward,
  reason: null,
  quantity,
  is_anonymous: false,
  valid_until: validUntil,
});

describe("coverOf", () => {
  it("marks a member who is out without a bounty as exposed", () => {
    expect(coverOf(status("Okay"), [], NOW)).toBe("exposed");
  });

  it("waits for the bounty check before calling a member exposed", () => {
    expect(coverOf(status("Okay"), undefined, NOW)).toBe("unchecked");
  });

  it("counts a member who is out with a claimable bounty as bountied", () => {
    expect(coverOf(status("Okay"), [bounty(100_000)], NOW)).toBe("bountied");
  });

  it("treats members in hospital, flying, abroad or in jail as turtling", () => {
    expect(coverOf(status("Abroad"), [], NOW)).toBe("turtling");
    expect(coverOf(status("Hospital", NOW + LEAVING_SOON_SECONDS + 60), [], NOW)).toBe("turtling");
    expect(coverOf(status("Traveling"), undefined, NOW)).toBe("turtling");
    expect(coverOf(status("Jail", NOW + 600), undefined, NOW)).toBe("turtling");
  });

  it("flags a hospital stay that is about to end", () => {
    expect(coverOf(status("Hospital", NOW + 120), undefined, NOW)).toBe("leaving");
  });

  it("treats a hospital stay that has ended as out", () => {
    expect(coverOf(status("Hospital", NOW - 5), [], NOW)).toBe("exposed");
  });
});

describe("activeBounties", () => {
  it("drops bounties that have expired", () => {
    const live = bounty(100_000);
    expect(activeBounties([bounty(50_000, NOW - 1), live], NOW)).toEqual([live]);
  });
});

describe("bountyTotal", () => {
  it("adds up every bounty and its quantity", () => {
    expect(bountyTotal([bounty(100_000, NOW + 60, 2), bounty(50_000)])).toEqual({
      reward: 250_000,
      count: 3,
    });
  });
});

describe("hospitalReason", () => {
  it("strips the link Torn puts around a name", () => {
    const hospital = {
      ...status("Hospital", NOW + 600),
      details:
        'Hospitalized by <a href = "http://www.torn.com/profiles.php?XID=1">Some&amp;One</a>',
    };
    expect(hospitalReason(hospital)).toBe("Hospitalized by Some&One");
  });

  it("says nothing for members out of hospital", () => {
    expect(hospitalReason({ ...status("Okay"), details: "Hospitalized by X" })).toBeNull();
  });
});

describe("hit by the enemy", () => {
  const enemy = enemyOf({ "7": { name: "Brati6ka" } });
  const attacked = (details: string, until = NOW + 3600) => ({
    ...status("Hospital", until),
    details,
  });

  it("is not turtling when an enemy member put them in hospital", () => {
    const linked = attacked(
      'Attacked by <a href = "http://www.torn.com/profiles.php?XID=7">Brati6ka</a>',
    );
    expect(coverOf(linked, undefined, NOW, enemy)).toBe("hit");
    expect(coverOf(attacked("Attacked by brati6ka"), undefined, NOW, enemy)).toBe("hit");
  });

  it("still counts other attackers and anonymous attacks as turtling", () => {
    expect(coverOf(attacked("Attacked by Hunter"), undefined, NOW, enemy)).toBe("turtling");
    expect(coverOf(attacked("Attacked by someone"), undefined, NOW, enemy)).toBe("turtling");
    expect(coverOf(attacked("Attacked by Brati6ka"), undefined, NOW)).toBe("turtling");
  });

  it("puts a stay that is about to end under leaving, whoever caused it", () => {
    expect(coverOf(attacked("Attacked by Brati6ka", NOW + 600), undefined, NOW, enemy)).toBe(
      "leaving",
    );
  });
});
