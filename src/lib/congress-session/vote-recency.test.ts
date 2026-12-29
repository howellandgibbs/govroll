import { describe, expect, it } from "vitest";
import { getLastVoteAt } from "./vote-recency";

const stored = (votedAt: string | null) =>
  getLastVoteAt(
    {
      $queryRaw: async () => (votedAt ? [{ votedAt: new Date(votedAt) }] : []),
    } as unknown as Parameters<typeof getLastVoteAt>[0],
    "house",
  );

describe("getLastVoteAt", () => {
  it("turns the stored Washington time into the moment of the vote", async () => {
    // Roll call 383, Dec 21, 2026, at 4:41 p.m. Eastern.
    expect(await stored("2026-12-21T16:41:00Z")).toEqual(
      new Date("2026-12-21T21:41:00Z"),
    );
  });

  it("has no time for a vote only its day is known of", async () => {
    expect(await stored("2026-11-19T00:00:00Z")).toBeNull();
    expect(await stored(null)).toBeNull();
  });
});
