/**
 * What the vote card says about a roll call. The counts are real votes of the
 * 119th Congress: the official result, and the member rows the site held for it
 * in December 2026.
 */
import { describe, it, expect } from "vitest";
import { tallyRollCall, rollCallOutcome } from "@/lib/votes";

describe("tallyRollCall", () => {
  it("treats House Aye/No as equivalent to Senate Yea/Nay", () => {
    expect(
      tallyRollCall([
        { vote: "Aye", count: 230 },
        { vote: "No", count: 200 },
      ]),
    ).toEqual({ yea: 230, nay: 200, present: 0, notVoting: 0 });

    expect(
      tallyRollCall([
        { vote: "Yea", count: 55 },
        { vote: "Nay", count: 45 },
      ]),
    ).toEqual({ yea: 55, nay: 45, present: 0, notVoting: 0 });
  });

  it("buckets Present and Not Voting separately", () => {
    expect(
      tallyRollCall([
        { vote: "Yea", count: 52 },
        { vote: "Nay", count: 44 },
        { vote: "Present", count: 1 },
        { vote: "Not Voting", count: 3 },
      ]),
    ).toEqual({ yea: 52, nay: 44, present: 1, notVoting: 3 });
  });
});

describe("rollCallOutcome", () => {
  const rows = (yea: number, nay: number, present = 0, notVoting = 0) => [
    { vote: "Yea", count: yea },
    { vote: "Nay", count: nay },
    { vote: "Present", count: present },
    { vote: "Not Voting", count: notVoting },
  ];
  const official = (yeas: number, nays: number, carried: boolean) => ({
    yeas,
    nays,
    present: null,
    carried,
    date: "2025-06-12",
  });

  describe("with the official result", () => {
    it.each([
      // [bill, chamber, our rows, official count, carried]
      ["H.R. 4", "house", rows(211, 211, 0, 6), [214, 212], true],
      ["H.J.Res. 130", "house", rows(212, 212, 0, 6), [214, 212], true],
      ["H.R. 4553", "house", rows(212, 213, 0, 3), [214, 213], true],
      ["S.J.Res. 49", "senate", rows(49, 48, 0, 2), [49, 49], false],
      ["S.J.Res. 82", "senate", rows(50, 49), [50, 50], false],
      // Not a tie: the Vice President's vote is in the official count.
      ["H.R. 1", "senate", rows(49, 50), [51, 50], true],
      // A majority, but the Senate had agreed it would take 60.
      ["H.R. 5371", "senate", rows(54, 45), [55, 45], false],
    ] as const)(
      "%s reports what the clerk wrote, not our count",
      (_bill, chamber, votes, [yeas, nays], carried) => {
        const outcome = rollCallOutcome({
          chamber,
          category: "passage",
          votes: [...votes],
          result: official(yeas, nays, carried),
        });
        expect(outcome).toMatchObject({
          result: carried ? "Passed" : "Failed",
          tally: { yea: yeas, nay: nays },
        });
      },
    );

    it("adds who was absent when our rows match the official count", () => {
      // H.R. 4758. The House's clerk gives the members present.
      expect(
        rollCallOutcome({
          chamber: "house",
          category: "passage",
          votes: rows(210, 199, 1, 22),
          result: { ...official(210, 199, true), present: 1 },
        })?.tally,
      ).toEqual({ yea: 210, nay: 199, present: 1, notVoting: 22 });
      // H.R. 6500. The Senate's doesn't, so they come from our rows.
      expect(
        rollCallOutcome({
          chamber: "senate",
          category: "passage",
          votes: rows(90, 6, 1, 3),
          result: official(90, 6, true),
        })?.tally,
      ).toEqual({ yea: 90, nay: 6, present: 1, notVoting: 3 });
    });

    it("leaves absences out when votes are missing, as some of them may be", () => {
      // H.R. 1's first passage.
      expect(
        rollCallOutcome({
          chamber: "house",
          category: "passage",
          votes: rows(212, 213, 1, 2),
          result: { ...official(215, 214, true), present: 1 },
        })?.tally,
      ).toEqual({ yea: 215, nay: 214, present: 1, notVoting: 0 });
    });
  });

  describe("until the official result has been read", () => {
    const from = (
      chamber: string,
      category: string,
      votes: ReturnType<typeof rows>,
    ) => rollCallOutcome({ chamber, category, votes })?.result ?? null;

    it("goes by our rows when they settle it", () => {
      expect(from("house", "passage", rows(231, 196, 0, 4))).toBe("Passed");
      expect(from("house", "passage", rows(188, 239, 0, 4))).toBe("Failed");
      expect(from("senate", "passage", rows(72, 26, 0, 2))).toBe("Passed");
    });

    it("holds the fast track and an override to two-thirds", () => {
      expect(from("house", "passage_suspension", rows(250, 175, 0, 6))).toBe(
        "Failed",
      );
      expect(from("house", "passage_suspension", rows(405, 5, 0, 20))).toBe(
        "Passed",
      );
      expect(from("house", "veto_override", rows(236, 177, 0, 18))).toBe(
        "Failed",
      );
      expect(from("senate", "veto_override", rows(98, 1, 0, 1))).toBe("Passed");
    });

    it("says nothing when the members missing could have changed it", () => {
      // H.R. 4 and H.J.Res. 130, which passed, and H.Con.Res. 68, which tied.
      expect(from("house", "passage", rows(211, 211, 0, 6))).toBeNull();
      expect(from("house", "passage", rows(212, 212, 0, 6))).toBeNull();
      expect(from("house", "passage", rows(215, 215, 0, 1))).toBeNull();
    });

    it("says nothing about a close Senate vote", () => {
      // The Vice President carried H.R. 1. H.R. 5371 needed 60.
      expect(from("senate", "passage", rows(50, 50))).toBeNull();
      expect(from("senate", "passage", rows(55, 45))).toBeNull();
    });

    it("gives no count when much of the record is missing", () => {
      // From 2024: H.R. 8281 passed 221-198 and H.R. 82 passed 327-75.
      expect(from("house", "passage", rows(0, 103, 0, 8))).toBeNull();
      expect(from("house", "passage_suspension", rows(25, 70, 1, 14))).toBe(
        null,
      );
      // Not in doubt, but 67 members short.
      expect(from("house", "passage_suspension", rows(324, 2, 1, 41))).toBe(
        null,
      );
      expect(from("senate", "passage", rows(86, 1, 0, 1))).toBeNull();
    });
  });

  it("copes with a chamber it doesn't know", () => {
    expect(
      rollCallOutcome({
        chamber: null,
        category: "passage",
        votes: rows(300, 100),
      }),
    ).toBeNull();
  });
});
