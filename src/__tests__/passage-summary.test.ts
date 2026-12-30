import { describe, it, expect } from "vitest";
import {
  summarizeChamberPassage,
  chamberIsRelevant,
} from "@/lib/passage-summary";

type Actions = Parameters<typeof summarizeChamberPassage>[1];

const zero = {
  house: { passage: 0, procedural: 0 },
  senate: { passage: 0, procedural: 0 },
};

const DURING_THE_119TH = new Date("2026-12-28T12:00:00Z");

/** With no `actions`, the stored status is all there is to go on. */
function summarize(
  bill: { billType: string; currentStatus: string; title?: string },
  rollCalls: Parameters<typeof summarizeChamberPassage>[2],
  actions: Actions = [],
  { congressNumber = 119, now = DURING_THE_119TH } = {},
) {
  return summarizeChamberPassage(
    { title: "A bill", ...bill, congressNumber, latestActionDate: null },
    actions,
    rollCalls,
    now,
  );
}

/** A row of the action log. The Library of Congress's rows name no chamber. */
function floor(date: string, chamber: string | null, text: string) {
  return { actionDate: new Date(date), chamber, text, actionType: "Floor" };
}

function introduced(date: string, chamber: "House" | "Senate") {
  return {
    actionDate: new Date(date),
    chamber: null,
    text: `Introduced in ${chamber}`,
    actionType: "IntroReferral",
  };
}

describe("summarizeChamberPassage", () => {
  it("enacted bill with no roll calls in either chamber = voice/UC both sides", () => {
    const out = summarize(
      { billType: "house_bill", currentStatus: "enacted_signed" },
      zero,
    );
    expect(out).toHaveLength(2);
    expect(out.find((c) => c.chamber === "house")?.status).toBe(
      "passed_without_rollcall",
    );
    expect(out.find((c) => c.chamber === "senate")?.status).toBe(
      "passed_without_rollcall",
    );
  });

  it("enacted bill with House passage roll call only = Senate passed by voice/UC", () => {
    const out = summarize(
      { billType: "house_bill", currentStatus: "enacted_signed" },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 0, procedural: 0 },
      },
    );
    expect(out.find((c) => c.chamber === "house")?.status).toBe(
      "passed_with_rollcall",
    );
    expect(out.find((c) => c.chamber === "senate")?.status).toBe(
      "passed_without_rollcall",
    );
  });

  it("procedural-only roll calls do NOT classify a chamber as passed_with_rollcall", () => {
    // Motion to recommit was a recorded vote, but passage itself was voice.
    const out = summarize(
      { billType: "house_bill", currentStatus: "enacted_signed" },
      {
        house: { passage: 0, procedural: 1 },
        senate: { passage: 0, procedural: 0 },
      },
    );
    const house = out.find((c) => c.chamber === "house");
    expect(house?.status).toBe("passed_without_rollcall");
    expect(house?.proceduralRollCallCount).toBe(1);
  });

  it("bill passed House only, Senate pending", () => {
    const out = summarize(
      { billType: "house_bill", currentStatus: "pass_over_house" },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 0, procedural: 0 },
      },
    );
    expect(out.find((c) => c.chamber === "house")?.status).toBe(
      "passed_with_rollcall",
    );
    expect(out.find((c) => c.chamber === "senate")?.status).toBe("pending");
  });

  it("vetoed bill — both chambers passed", () => {
    const out = summarize(
      { billType: "house_bill", currentStatus: "vetoed_pocket" },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 1, procedural: 0 },
      },
    );
    expect(out).toHaveLength(2);
    expect(out.every((c) => c.status === "passed_with_rollcall")).toBe(true);
  });

  it("conference-committee status still surfaces both chambers", () => {
    const out = summarize(
      { billType: "senate_bill", currentStatus: "conference_sent" },
      {
        house: { passage: 0, procedural: 0 },
        senate: { passage: 1, procedural: 0 },
      },
    );
    expect(out).toHaveLength(2);
    expect(out.find((c) => c.chamber === "house")?.status).toBe(
      "passed_without_rollcall",
    );
  });

  it("pending chamber preserves procedural roll call count", () => {
    // S.J.Res. 32 style: still "introduced" but a motion to discharge
    // has already been voted on. The procedural count must not be
    // zeroed out — the UI uses it to surface per-rep procedural votes.
    const out = summarize(
      { billType: "senate_joint_resolution", currentStatus: "introduced" },
      {
        house: { passage: 0, procedural: 0 },
        senate: { passage: 0, procedural: 1 },
      },
    );
    const senate = out.find((c) => c.chamber === "senate");
    expect(senate?.status).toBe("pending");
    expect(senate?.proceduralRollCallCount).toBe(1);
    expect(senate?.passageRollCallCount).toBe(0);
  });

  it("introduced bill — origin chamber relevant but pending", () => {
    const out = summarize(
      { billType: "house_bill", currentStatus: "introduced" },
      zero,
    );
    expect(out.find((c) => c.chamber === "house")?.status).toBe("pending");
    // Senate is not relevant yet
    expect(out.find((c) => c.chamber === "senate")).toBeUndefined();
  });

  it("Senate bill that only passed Senate — House not yet relevant", () => {
    const out = summarize(
      { billType: "senate_bill", currentStatus: "reported" },
      zero,
    );
    expect(out.find((c) => c.chamber === "senate")?.status).toBe("pending");
    expect(out.find((c) => c.chamber === "house")).toBeUndefined();
  });

  it("simple Senate resolution agreed by UC — origin passed without rollcall, House not relevant", () => {
    // sres/686 case: Senate Resolution agreed to by Unanimous Consent.
    // Simple resolutions (sres/hres) live and die in their origin chamber.
    const out = summarize(
      { billType: "senate_resolution", currentStatus: "passed_simpleres" },
      zero,
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.chamber).toBe("senate");
    expect(out[0]?.status).toBe("passed_without_rollcall");
  });

  it("simple House resolution with recorded passage roll call", () => {
    const out = summarize(
      { billType: "house_resolution", currentStatus: "passed_simpleres" },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 0, procedural: 0 },
      },
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.chamber).toBe("house");
    expect(out[0]?.status).toBe("passed_with_rollcall");
  });

  it("concurrent resolution passed by both chambers — both surfaced", () => {
    const out = summarize(
      {
        billType: "senate_concurrent_resolution",
        currentStatus: "passed_concurrentres",
      },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 0, procedural: 0 },
      },
    );
    expect(out).toHaveLength(2);
    expect(out.find((c) => c.chamber === "senate")?.status).toBe(
      "passed_without_rollcall",
    );
    expect(out.find((c) => c.chamber === "house")?.status).toBe(
      "passed_with_rollcall",
    );
  });

  it("fail_originating_house — origin House rejected on passage, Senate not relevant", () => {
    const out = summarize(
      { billType: "house_bill", currentStatus: "fail_originating_house" },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 0, procedural: 0 },
      },
    );
    expect(out).toHaveLength(1);
    const house = out.find((c) => c.chamber === "house");
    expect(house?.status).toBe("rejected");
    expect(house?.rejectionReason).toBe("passage");
    expect(house?.passageRollCallCount).toBe(1);
    expect(out.find((c) => c.chamber === "senate")).toBeUndefined();
  });

  it("fail_originating_senate — origin Senate rejected, House not relevant", () => {
    const out = summarize(
      { billType: "senate_bill", currentStatus: "fail_originating_senate" },
      {
        house: { passage: 0, procedural: 0 },
        senate: { passage: 1, procedural: 0 },
      },
    );
    expect(out).toHaveLength(1);
    const senate = out.find((c) => c.chamber === "senate");
    expect(senate?.status).toBe("rejected");
    expect(senate?.rejectionReason).toBe("passage");
  });

  it("fail_second_house — Senate-origin bill cleared Senate, then House rejected it", () => {
    const out = summarize(
      { billType: "senate_bill", currentStatus: "fail_second_house" },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 1, procedural: 0 },
      },
    );
    expect(out).toHaveLength(2);
    expect(out.find((c) => c.chamber === "senate")?.status).toBe(
      "passed_with_rollcall",
    );
    const house = out.find((c) => c.chamber === "house");
    expect(house?.status).toBe("rejected");
    expect(house?.rejectionReason).toBe("passage");
  });

  it("prov_kill_cloturefailed on a House bill — House passed, Senate rejected on cloture", () => {
    const out = summarize(
      { billType: "house_bill", currentStatus: "prov_kill_cloturefailed" },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 0, procedural: 1 },
      },
    );
    expect(out).toHaveLength(2);
    expect(out.find((c) => c.chamber === "house")?.status).toBe(
      "passed_with_rollcall",
    );
    const senate = out.find((c) => c.chamber === "senate");
    expect(senate?.status).toBe("rejected");
    expect(senate?.rejectionReason).toBe("cloture");
    expect(senate?.proceduralRollCallCount).toBe(1);
  });

  it("prov_kill_cloturefailed on a Senate bill — cloture failed before Senate could pass; House not relevant", () => {
    const out = summarize(
      { billType: "senate_bill", currentStatus: "prov_kill_cloturefailed" },
      {
        house: { passage: 0, procedural: 0 },
        senate: { passage: 0, procedural: 1 },
      },
    );
    expect(out).toHaveLength(1);
    const senate = out.find((c) => c.chamber === "senate");
    expect(senate?.status).toBe("rejected");
    expect(senate?.rejectionReason).toBe("cloture");
    expect(out.find((c) => c.chamber === "house")).toBeUndefined();
  });

  it("prov_kill_suspensionfailed on a Senate bill — Senate passed, then House suspension failed", () => {
    const out = summarize(
      { billType: "senate_bill", currentStatus: "prov_kill_suspensionfailed" },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 1, procedural: 0 },
      },
    );
    expect(out).toHaveLength(2);
    expect(out.find((c) => c.chamber === "senate")?.status).toBe(
      "passed_with_rollcall",
    );
    const house = out.find((c) => c.chamber === "house");
    expect(house?.status).toBe("rejected");
    expect(house?.rejectionReason).toBe("suspension");
  });

  it("prov_kill_suspensionfailed on a House bill — suspension failed in origin House; Senate not relevant", () => {
    const out = summarize(
      { billType: "house_bill", currentStatus: "prov_kill_suspensionfailed" },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 0, procedural: 0 },
      },
    );
    expect(out).toHaveLength(1);
    const house = out.find((c) => c.chamber === "house");
    expect(house?.status).toBe("rejected");
    expect(house?.rejectionReason).toBe("suspension");
    expect(out.find((c) => c.chamber === "senate")).toBeUndefined();
  });

  it("marks an amendment, which needs two-thirds in any vote to pass it", () => {
    // H.J.Res. 139 of the 119th.
    const lost = {
      billType: "house_joint_resolution",
      currentStatus: "prov_kill_suspensionfailed",
    };
    const votes = {
      house: { passage: 1, procedural: 0 },
      senate: { passage: 0, procedural: 0 },
    };
    const title =
      "Proposing an amendment to the Constitution of the United States requiring a balanced budget for the Federal Government.";
    const rejected = { status: "rejected", rejectionReason: "suspension" };
    expect(summarize({ ...lost, title }, votes)).toMatchObject([
      { ...rejected, amendment: true },
    ]);
    expect(summarize(lost, votes)).toMatchObject([
      { ...rejected, amendment: false },
    ]);
  });

  it("takes a passage from the log when the stored status is behind", () => {
    // The Farm Bill, May 2026: stored as reported from committee after the
    // House had passed it, and the page said the House hadn't voted.
    const bill = { billType: "house_bill", currentStatus: "reported" };
    const votes = {
      house: { passage: 1, procedural: 1 },
      senate: { passage: 0, procedural: 0 },
    };
    const passed = summarize(bill, votes, [
      introduced("2026-02-13", "House"),
      floor(
        "2026-04-30",
        "House",
        "On passage Passed by the Yeas and Nays: 224 - 200 (Roll no. 152).",
      ),
    ]);
    expect(passed.map((c) => [c.chamber, c.status])).toEqual([
      ["house", "passed_with_rollcall"],
      ["senate", "pending"],
    ]);

    // Before the log has it, all we know is that a vote was held.
    expect(summarize(bill, votes)[0].status).toBe("voted");
  });

  it("never takes a vote on passage to mean the bill passed", () => {
    // H.R. 11244 lost 205-216.
    const bill = { billType: "house_bill", currentStatus: "introduced" };
    const votes = {
      house: { passage: 1, procedural: 0 },
      senate: { passage: 0, procedural: 0 },
    };
    const [house, ...others] = summarize(bill, votes, [
      introduced("2026-11-20", "House"),
      floor(
        "2026-12-16",
        "House",
        "On motion to suspend the rules and pass the bill Failed by the Yeas and Nays: (2/3 required): 205 - 216 (Roll no. 366).",
      ),
    ]);
    expect(house).toMatchObject({
      status: "rejected",
      rejectionReason: "suspension",
      how: "recorded",
      count: { yeas: 205, nays: 216 },
    });
    expect(others).toEqual([]);
  });

  it("doesn't take an ended Congress's bill with no action log for one nobody voted on", () => {
    // The House passed the American Health Care Act in 2017. Most bills that
    // old are stored as introduced, without their actions.
    const bill = { billType: "house_bill", currentStatus: "introduced" };
    const then = { congressNumber: 115 };
    const log = [introduced("2017-03-20", "House")];
    expect(summarize(bill, zero, [], then)).toMatchObject([
      { status: "pending", ended: true, unknown: true },
    ]);
    expect(summarize(bill, zero, log, then)).toMatchObject([
      { status: "pending", ended: true, unknown: false },
    ]);
    // In a sitting Congress, a log that isn't here yet soon will be.
    expect(summarize(bill, zero)).toMatchObject([
      { status: "pending", ended: false, unknown: false },
    ]);
  });

  it("procedural roll call alone does not mean a vote on passage", () => {
    // Cloture / motion-to-discharge votes happen on pending bills all
    // the time and don't imply passage.
    const out = summarize(
      { billType: "senate_bill", currentStatus: "introduced" },
      {
        house: { passage: 0, procedural: 0 },
        senate: { passage: 0, procedural: 1 },
      },
    );
    const senate = out.find((c) => c.chamber === "senate");
    expect(senate?.status).toBe("pending");
    expect(senate?.proceduralRollCallCount).toBe(1);
  });
});

describe("how each chamber decided", () => {
  it("gives the official count of a recorded vote we don't hold", () => {
    // H.J.Res. 7 of the 118th became law in 2023, a year before our votes
    // start. The page said there was no record of how anybody voted.
    const out = summarize(
      {
        billType: "house_joint_resolution",
        currentStatus: "enacted_signed",
      },
      zero,
      [
        introduced("2023-01-09", "House"),
        floor(
          "2023-02-01",
          "House",
          "On passage Passed by the Yeas and Nays: 229 - 197 (Roll no. 104). (consideration: CR H608)",
        ),
        floor(
          "2023-02-01",
          null,
          "Passed/agreed to in House: On passage Passed by the Yeas and Nays: 229 - 197 (Roll no. 104). (consideration: CR H608)",
        ),
        floor(
          "2023-03-29",
          "Senate",
          "Passed Senate without amendment by Yea-Nay Vote. 68 - 23. Record Vote Number: 80.",
        ),
      ],
      { congressNumber: 118 },
    );
    expect(out).toMatchObject([
      {
        chamber: "house",
        status: "passed_without_rollcall",
        how: "recorded",
        count: { yeas: 229, nays: 197 },
      },
      {
        chamber: "senate",
        status: "passed_without_rollcall",
        how: "recorded",
        count: { yeas: 68, nays: 23 },
      },
    ]);
  });

  it("says when it was a voice vote or unanimous consent", () => {
    // H.R. 504
    const out = summarize(
      { billType: "house_bill", currentStatus: "passed_bill" },
      zero,
      [
        introduced("2025-01-16", "House"),
        floor(
          "2025-07-14",
          "House",
          "On motion to suspend the rules and pass the bill Agreed to by voice vote. (text: CR H3228-3229)",
        ),
        floor(
          "2025-12-11",
          "Senate",
          "Passed Senate without amendment by Unanimous Consent. (consideration: CR S8693)",
        ),
      ],
    );
    expect(out.map((c) => c.how)).toEqual(["voice", "consent"]);
    expect(out.every((c) => c.status === "passed_without_rollcall")).toBe(true);
  });

  it("says when a resolution was adopted by the terms of another", () => {
    // H.Res. 668
    const out = summarize(
      { billType: "house_resolution", currentStatus: "passed_simpleres" },
      zero,
      [
        introduced("2025-09-02", "House"),
        floor(
          "2025-09-03",
          "House",
          "Pursuant to the provisions of H. Res. 672, H. Res. 668 is considered passed House. (consideration: CR H3780; text: CR H3780)",
        ),
      ],
    );
    expect(out).toMatchObject([
      { status: "passed_without_rollcall", how: "rule" },
    ]);
  });

  it("keeps the voice vote a bill passed by when a resolution settled the rest", () => {
    // H.R. 1520
    const [house] = summarize(
      { billType: "house_bill", currentStatus: "enacted_signed" },
      zero,
      [
        introduced("2025-02-24", "House"),
        floor(
          "2025-06-23",
          "House",
          "On motion to suspend the rules and pass the bill Agreed to by voice vote. (text: CR H2858-2859)",
        ),
        floor(
          "2026-11-19",
          "Senate",
          "Passed Senate with an amendment by Unanimous Consent.",
        ),
        floor(
          "2026-12-09",
          "House",
          "House agreed to Senate amendment with amendment pursuant to H. Res. 1689",
        ),
      ],
    );
    expect(house).toMatchObject({
      status: "passed_without_rollcall",
      how: "rule",
      earlier: "voice",
    });
  });

  it("claims nothing about a passage the log doesn't show", () => {
    const [house, senate] = summarize(
      { billType: "house_bill", currentStatus: "enacted_signed" },
      zero,
    );
    for (const chamber of [house, senate]) {
      expect(chamber.status).toBe("passed_without_rollcall");
      expect(chamber.how).toBeUndefined();
      expect(chamber.count).toBeUndefined();
    }
  });

  it("isn't misled by a vote on something else the same day", () => {
    // H.R. 9237's motion to recommit was a recorded vote; passage was not.
    const [house] = summarize(
      { billType: "house_bill", currentStatus: "pass_over_house" },
      {
        house: { passage: 0, procedural: 1 },
        senate: { passage: 0, procedural: 0 },
      },
      [
        introduced("2025-08-01", "House"),
        floor(
          "2026-11-11",
          "House",
          "On motion to recommit Failed by the Yeas and Nays: 210 - 211 (Roll no. 249).",
        ),
        floor("2026-11-11", "House", "On passage Passed by voice vote."),
      ],
    );
    expect(house).toMatchObject({
      status: "passed_without_rollcall",
      how: "voice",
    });
    expect(house.count).toBeUndefined();
  });

  it("tells a resolution the House tabled from one it voted down", () => {
    // H.Res. 939. It was stored as passed.
    const [house] = summarize(
      { billType: "house_resolution", currentStatus: "passed_simpleres" },
      {
        house: { passage: 0, procedural: 1 },
        senate: { passage: 0, procedural: 0 },
      },
      [
        introduced("2025-12-10", "House"),
        floor(
          "2025-12-11",
          "House",
          "On motion to table the measure Agreed to by the Yeas and Nays: 237 - 140, 47 Present (Roll no. 322).",
        ),
      ],
    );
    expect(house).toMatchObject({
      status: "rejected",
      rejectionReason: "tabled",
      how: "recorded",
      count: { yeas: 237, nays: 140 },
    });
  });

  it("tells a resolution the Senate set aside from one it voted down", () => {
    // S.J.Res. 12
    const [senate] = summarize(
      { billType: "senate_joint_resolution", currentStatus: "introduced" },
      {
        house: { passage: 0, procedural: 0 },
        senate: { passage: 0, procedural: 1 },
      },
      [
        introduced("2025-02-04", "Senate"),
        {
          ...floor(
            "2025-02-27",
            "Senate",
            "Indefinitely postponed by Senate by Unanimous Consent.",
          ),
          chamber: null,
        },
      ],
    );
    expect(senate).toMatchObject({
      status: "rejected",
      rejectionReason: "postponed",
      how: "consent",
    });
  });

  it("names the chamber that voted down the other's version", () => {
    // H.R. 4931
    const [house, senate] = summarize(
      { billType: "house_bill", currentStatus: "pass_back_senate" },
      {
        house: { passage: 1, procedural: 0 },
        senate: { passage: 0, procedural: 0 },
      },
      [
        introduced("2025-08-08", "House"),
        floor(
          "2026-09-14",
          "House",
          "On motion to suspend the rules and pass the bill, as amended Agreed to by voice vote. (text: CR H5562)",
        ),
        floor(
          "2026-12-07",
          "Senate",
          "Passed Senate with an amendment by Unanimous Consent. (text of amendment in the nature of a substitute: CR S6015-6016)",
        ),
        {
          ...floor(
            "2026-12-16",
            "House",
            "On motion that the House suspend the rules and agree to the Senate amendment Failed by the Yeas and Nays: (2/3 required): 216 - 208 (Roll no. 373).",
          ),
          actionType: "ResolvingDifferences",
        },
      ],
    );
    expect(house).toMatchObject({
      status: "rejected",
      rejectionReason: "changes",
      count: { yeas: 216, nays: 208 },
    });
    expect(senate).toMatchObject({
      status: "passed_without_rollcall",
      how: "consent",
    });
  });

  it("says when its Congress has ended", () => {
    const bill = { billType: "house_bill", currentStatus: "introduced" };
    const at = (now: string) =>
      summarize(bill, zero, [], { now: new Date(now) })[0].ended;
    expect(at("2027-01-03T16:59:00Z")).toBe(false);
    expect(at("2027-01-03T17:00:00Z")).toBe(true);
  });
});

describe("chamberIsRelevant", () => {
  it("non-origin chamber becomes relevant after crossover", () => {
    expect(
      chamberIsRelevant("senate", {
        billType: "house_bill",
        currentStatus: "pass_over_house",
      }),
    ).toBe(true);
  });

  it("non-origin chamber not relevant while bill is pre-passage", () => {
    expect(
      chamberIsRelevant("senate", {
        billType: "house_bill",
        currentStatus: "introduced",
      }),
    ).toBe(false);
  });
});
