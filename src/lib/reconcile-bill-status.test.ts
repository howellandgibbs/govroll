import { describe, it, expect } from "vitest";
import { readBillHistory } from "./bill-events";
import { checkStoredStatus, reconcileStatus } from "./reconcile-bill-status";
import type { CongressAction } from "./congress-api";

// Compact builder for congress.gov action rows. Dates only need to be
// distinct/orderable for the few date-comparison branches.
function action(
  text: string,
  opts: {
    type?: string | null;
    chamber?: string | null;
    date?: string;
  } = {},
): CongressAction {
  return {
    text,
    type: opts.type ?? "Floor",
    chamber: opts.chamber ?? null,
    actionDate: opts.date ?? "2026-01-01",
  };
}

const check = (stored: string, billType: string, actions: CongressAction[]) =>
  reconcileStatus(stored, billType, readBillHistory(billType, actions));

const INTRODUCED = action("Introduced in House", {
  type: "IntroReferral",
  chamber: null,
});

describe("reconcileStatus — enacted", () => {
  it("introduced bill that became public law → enacted_signed", () => {
    const actions = [
      action("Became Public Law No: 119-91.", {
        type: "President",
        date: "2026-05-19",
      }),
      action("Signed by President.", { type: "President", date: "2026-05-19" }),
      action("Presented to President.", {
        chamber: "House",
        date: "2026-05-12",
      }),
      INTRODUCED,
    ];
    expect(check("introduced", "house_bill", actions)).toBe("enacted_signed");
  });

  it("passed_bill that was signed → enacted_signed (no separate law row)", () => {
    const actions = [
      action("Signed by President.", { type: "President", date: "2026-04-13" }),
      action("Passed/agreed to in Senate: Passed Senate.", {
        chamber: null,
        date: "2026-03-01",
      }),
    ];
    expect(check("passed_bill", "senate_bill", actions)).toBe("enacted_signed");
  });

  it("private law → enacted_signed", () => {
    const actions = [
      action("Became Private Law No: 111-1.", {
        type: "President",
        date: "2010-05-01",
      }),
      INTRODUCED,
    ];
    expect(check("introduced", "house_bill", actions)).toBe("enacted_signed");
  });

  it("already enacted_signed → null (authoritative, never walked back)", () => {
    const actions = [
      action("Became Public Law No: 119-91.", { type: "President" }),
    ];
    expect(check("enacted_signed", "house_bill", actions)).toBeNull();
  });
});

describe("reconcileStatus — failed in origin chamber", () => {
  it("House bill voted down in the House → fail_originating_house", () => {
    const actions = [
      action(
        "Failed of passage/not agreed to in House On passage Failed by the Yeas and Nays: 209 - 215 (Roll no. 19).",
        { chamber: null, date: "2026-01-13" },
      ),
      action(
        "On passage Failed by the Yeas and Nays: 209 - 215 (Roll no. 19).",
        {
          chamber: "House",
          date: "2026-01-13",
        },
      ),
      INTRODUCED,
    ];
    expect(check("introduced", "house_bill", actions)).toBe(
      "fail_originating_house",
    );
  });

  it("corrects a bill mislabeled pass_over_house that actually failed in the House", () => {
    // The real house_bill-1329-119 case: loose /passed|agreed/ once promoted
    // it to pass_over_house; it had in fact failed on the floor.
    const actions = [
      action(
        "Failed of passage/not agreed to in House On passage Failed by the Yeas and Nays: 204 - 216 (Roll no. 188).",
        { chamber: null, date: "2026-05-21" },
      ),
      action(
        "On passage Failed by the Yeas and Nays: 204 - 216 (Roll no. 188).",
        {
          chamber: "House",
          date: "2026-05-21",
        },
      ),
    ];
    expect(check("pass_over_house", "house_bill", actions)).toBe(
      "fail_originating_house",
    );
  });

  it("Senate joint resolution failed in the Senate → fail_originating_senate", () => {
    const actions = [
      action(
        "Failed of passage in Senate by Yea-Nay Vote. 50 - 50. Record Vote Number: 654.",
        { chamber: "Senate", date: "2025-12-18" },
      ),
    ];
    expect(check("introduced", "senate_joint_resolution", actions)).toBe(
      "fail_originating_senate",
    );
  });

  it("a failed recommit motion does NOT count as a bill failure", () => {
    const actions = [
      action(
        "On motion to recommit Failed by the Yeas and Nays: 209 - 213 (Roll no. 18).",
        { chamber: "House" },
      ),
      INTRODUCED,
    ];
    expect(check("introduced", "house_bill", actions)).toBeNull();
  });

  it("failed an early vote but later passed → treated as passed, not failed", () => {
    const actions = [
      action("Passed/agreed to in House: On passage Passed by recorded vote.", {
        chamber: null,
        date: "2026-02-01",
      }),
      action(
        "On passage Failed by the Yeas and Nays: 200 - 220 (Roll no. 5).",
        {
          chamber: "House",
          date: "2026-01-10",
        },
      ),
      INTRODUCED,
    ];
    expect(check("introduced", "house_bill", actions)).toBe("pass_over_house");
  });

  it("a failed suspension vote is provisional, NOT a hard origin failure", () => {
    // The real house_joint_resolution-139 case — fell short of 2/3 under
    // suspension, but can still return under a rule.
    const actions = [
      action(
        "Failed of passage/not agreed to in House On motion to suspend the rules and pass the resolution Failed by the Yeas and Nays: (2/3 required): 211 - 207 (Roll no. 95).",
        { chamber: null },
      ),
      INTRODUCED,
    ];
    expect(check("introduced", "house_joint_resolution", actions)).toBe(
      "prov_kill_suspensionfailed",
    );
  });

  it("a 'Rule … passed House' cross-reference does not mask a real floor defeat", () => {
    // house_bill-1329-119: the rule resolution clearing the floor must not be
    // read as the bill passing and so suppress the genuine failure.
    const actions = [
      action(
        "Failed of passage/not agreed to in House On passage Failed by the Yeas and Nays: 204 - 216 (Roll no. 188).",
        { chamber: null, date: "2026-05-21" },
      ),
      action(
        "On passage Failed by the Yeas and Nays: 204 - 216 (Roll no. 188).",
        {
          chamber: "House",
          date: "2026-05-21",
        },
      ),
      action("Rule H. Res. 1300 passed House.", {
        chamber: "House",
        date: "2026-05-20",
      }),
      INTRODUCED,
    ];
    expect(check("pass_over_house", "house_bill", actions)).toBe(
      "fail_originating_house",
    );
  });
});

describe("reconcileStatus — vetoed", () => {
  it("passed_bill then vetoed → prov_kill_veto", () => {
    const actions = [
      action("Vetoed by President.", { type: "President", date: "2026-05-01" }),
      action("Passed/agreed to in Senate: Passed Senate.", {
        chamber: null,
        date: "2026-03-01",
      }),
    ];
    expect(check("passed_bill", "senate_bill", actions)).toBe("prov_kill_veto");
  });

  it("leaves a more-specific veto outcome (failed override) untouched", () => {
    const actions = [action("Veto message received.", { type: "President" })];
    expect(
      check("vetoed_override_fail_originating_house", "house_bill", actions),
    ).toBeNull();
  });
});

describe("reconcileStatus — simple resolutions are terminal in origin", () => {
  it("adopted H.Res. → passed_simpleres, not pass_over_house", () => {
    const actions = [
      action("On agreeing to the resolution Agreed to without objection.", {
        chamber: "House",
      }),
      INTRODUCED,
    ];
    expect(check("introduced", "house_resolution", actions)).toBe(
      "passed_simpleres",
    );
  });

  it("corrects an S.Res. mislabeled pass_over_senate → passed_simpleres", () => {
    const actions = [
      action(
        "Submitted in the Senate, considered, and agreed to without amendment and with a preamble by Unanimous Consent.",
        { chamber: "Senate" },
      ),
    ];
    expect(check("pass_over_senate", "senate_resolution", actions)).toBe(
      "passed_simpleres",
    );
  });

  it("self-executing adoption ('considered passed House') → passed_simpleres", () => {
    // house_resolution-375-119 — deemed passed under the terms of a rule, with
    // no separate roll-call row.
    const actions = [
      action(
        "Pursuant to the provisions of H. Res. 1014, H. Res. 375 is considered passed House as amended.",
        { chamber: "House" },
      ),
      INTRODUCED,
    ];
    expect(check("pass_over_house", "house_resolution", actions)).toBe(
      "passed_simpleres",
    );
  });

  it("already passed_simpleres → null", () => {
    const actions = [
      action("Passed/agreed to in Senate: Resolution agreed to.", {
        chamber: null,
      }),
    ];
    expect(check("passed_simpleres", "senate_resolution", actions)).toBeNull();
  });
});

describe("reconcileStatus — concurrent resolutions", () => {
  it("passed both chambers → passed_concurrentres", () => {
    const actions = [
      action("Passed/agreed to in Senate: Agreed to in Senate.", {
        chamber: null,
        date: "2026-03-01",
      }),
      action("On agreeing to the resolution Agreed to without objection.", {
        chamber: "House",
        date: "2026-02-01",
      }),
      INTRODUCED,
    ];
    expect(check("introduced", "house_concurrent_resolution", actions)).toBe(
      "passed_concurrentres",
    );
  });

  it("passed only the origin chamber → pass_over_house", () => {
    const actions = [
      action("On agreeing to the resolution Agreed to without objection.", {
        chamber: "House",
      }),
      INTRODUCED,
    ];
    expect(check("introduced", "house_concurrent_resolution", actions)).toBe(
      "pass_over_house",
    );
  });

  it("pass_over_house concurrent res that cleared the Senate → passed_concurrentres", () => {
    const actions = [
      action("Passed/agreed to in Senate: Agreed to in Senate.", {
        chamber: null,
      }),
      action("Passed/agreed to in House: Agreed to in House.", {
        chamber: null,
      }),
    ];
    expect(
      check("pass_over_house", "house_concurrent_resolution", actions),
    ).toBe("passed_concurrentres");
  });
});

describe("reconcileStatus — procedural noise is NOT passage", () => {
  const noise = [
    "Motion to proceed to consideration of measure agreed to in Senate.",
    "On ordering the previous question Agreed to without objection.",
    "On motion that the committee rise Agreed to by voice vote.",
    "Motion to reconsider laid on the table Agreed to without objection.",
    "The title of the measure was amended. Agreed to without objection.",
    "On agreeing to the Smith amendment Agreed to by voice vote.",
    "Rule H. Res. 1300 passed House.",
  ];
  for (const text of noise) {
    it(`"${text.slice(0, 40)}…" → null`, () => {
      const actions = [action(text, { chamber: "House" }), INTRODUCED];
      expect(check("introduced", "house_bill", actions)).toBeNull();
    });
  }
});

describe("reconcileStatus — real bicameral passage", () => {
  it("introduced bill that passed both chambers → passed_bill", () => {
    const actions = [
      action("Passed/agreed to in Senate: Passed Senate without amendment.", {
        chamber: null,
        date: "2026-03-01",
      }),
      action("Passed/agreed to in House: On passage Passed by recorded vote.", {
        chamber: null,
        date: "2026-02-01",
      }),
      INTRODUCED,
    ];
    expect(check("introduced", "house_bill", actions)).toBe("passed_bill");
  });

  it("introduced bill that passed only its origin → pass_over_house", () => {
    const actions = [
      action(
        "On motion to suspend the rules and pass the bill Agreed to by voice vote.",
        { chamber: "House" },
      ),
      INTRODUCED,
    ];
    expect(check("introduced", "house_bill", actions)).toBe("pass_over_house");
  });

  it("pass_over_senate bill that cleared the House → passed_bill", () => {
    const actions = [
      action("Passed/agreed to in House: Passed House.", { chamber: null }),
      action("Passed/agreed to in Senate: Passed Senate.", { chamber: null }),
    ];
    expect(check("pass_over_senate", "senate_bill", actions)).toBe(
      "passed_bill",
    );
  });

  it("introduced bill with no floor passage → null", () => {
    const actions = [
      action("Reported by the Committee on Natural Resources.", {
        type: "Committee",
        chamber: "House",
      }),
      INTRODUCED,
    ];
    expect(check("introduced", "house_bill", actions)).toBeNull();
  });
});

// The rows of real bills, as Congress.gov lists them.
describe("reconcileStatus — taking back a status that was never true", () => {
  it("H.R. 7380: a request to add sponsors is not passage", () => {
    const actions = [
      action(
        "ASSUMING FIRST SPONSORSHIP - Ms. Tenney asked unanimous consent that she may hereafter be considered as the first sponsor of H.R. 7380, a bill originally introduced by Representative Swalwell of California, for the purpose of adding cosponsors and requesting reprintings pursuant to clause 7 of rule XII. Agreed to without objection.",
        { chamber: "House", date: "2026-03-01" },
      ),
      INTRODUCED,
    ];
    expect(check("pass_over_house", "house_bill", actions)).toBe("introduced");
  });

  it("H.Res. 1100: referring a resolution to a committee is not adopting it", () => {
    const actions = [
      action(
        "On motion to refer Agreed to by the Yeas and Nays: 357 - 65, 1 Present (Roll no. 83).",
        { chamber: "House", date: "2026-03-04" },
      ),
      INTRODUCED,
    ];
    expect(check("passed_simpleres", "house_resolution", actions)).toBe(
      "introduced",
    );
  });

  it("H.R. 9600: a bill the Senate changed goes back to the House, not to the President", () => {
    const actions = [
      action(
        "Passed Senate: Passed Senate with an amendment by Unanimous Consent.",
        { date: "2026-12-20" },
      ),
      action(
        "Passed/agreed to in House: On motion to suspend the rules and pass the bill Agreed to by the Yeas and Nays: (2/3 required): 365 - 36 (Roll no. 325). (text: CR H6242)",
        { date: "2026-11-17" },
      ),
      INTRODUCED,
    ];
    expect(check("passed_bill", "house_bill", actions)).toBe(
      "pass_back_senate",
    );
  });

  it("keeps the stored status while the log is older than the bill's latest action", () => {
    const history = readBillHistory("house_bill", [INTRODUCED]);
    expect(
      reconcileStatus("pass_over_house", "house_bill", history, {
        upToDate: false,
      }),
    ).toBeNull();
    expect(reconcileStatus("pass_over_house", "house_bill", history)).toBe(
      "introduced",
    );
  });

  it("keeps the stored status when the log was cut short and shows nothing", () => {
    const actions = [
      action("Star Print ordered on the bill.", { chamber: "Senate" }),
    ];
    expect(check("pass_over_senate", "senate_bill", actions)).toBeNull();
  });

  it("keeps a recorded defeat the log doesn't describe", () => {
    expect(
      check("fail_second_senate", "house_bill", [
        action("Passed/agreed to in House: Passed House.", {
          date: "2025-02-01",
        }),
        INTRODUCED,
      ]),
    ).toBeNull();
  });
});

describe("reconcileStatus — how a bill became law", () => {
  const passed = [
    action("Passed/agreed to in Senate: Passed Senate.", {
      date: "2026-06-02",
    }),
    action("Passed/agreed to in House: Passed House.", { date: "2026-05-02" }),
    INTRODUCED,
  ];

  it("H.R. 6644: unsigned after ten days", () => {
    const actions = [
      action("Became Public Law No: 119-101.", {
        type: "BecameLaw",
        date: "2026-07-01",
      }),
      action("Sent to Archivist of the United States unsigned.", {
        type: "President",
        date: "2026-07-01",
      }),
      action("Presented to President.", { date: "2026-06-18" }),
      ...passed,
    ];
    expect(check("enacted_signed", "house_bill", actions)).toBe(
      "enacted_tendayrule",
    );
  });

  it("H.R. 185: vetoed, then passed again by two-thirds of each chamber", () => {
    const actions = [
      action("Became Public Law No: 119-164.", {
        type: "BecameLaw",
        date: "2026-12-17",
      }),
      action(
        "Passed Senate over veto: Passed Senate over veto by Yea-Nay Vote. 98 - 1. Record Vote Number: 316.",
        { type: "Veto", date: "2026-12-17" },
      ),
      action(
        "Passed House over veto Two-thirds of the Members present having voted in the affirmative the bill is passed, the objections of the President to the contrary notwithstanding. Passed by the Yeas and Nays: (2/3 required): 415 - 5 (Roll no. 379).",
        { type: "Veto", date: "2026-12-17" },
      ),
      action("Vetoed by President.", { type: "President", date: "2026-12-16" }),
      ...passed,
    ];
    expect(check("enacted_signed", "house_bill", actions)).toBe(
      "enacted_veto_override",
    );
  });

  it("stays a law when the log we hold stops before it was signed", () => {
    expect(check("enacted_signed", "house_bill", passed)).toBeNull();
  });
});

describe("checkStoredStatus", () => {
  const row = (actionDate: string, text: string, actionType = "Floor") => ({
    actionDate: new Date(actionDate),
    text,
    actionType,
    chamber: null,
  });
  const stored = [
    row("2025-01-07", "Introduced in House", "IntroReferral"),
    row("2025-01-16", "Passed/agreed to in House: Passed House."),
  ];

  it("reads a bill's stored rows and dates the correction by the newest", () => {
    const { corrected, lastRead } = checkStoredStatus(
      {
        billType: "house_bill",
        currentStatus: "introduced",
        latestActionDate: new Date("2025-12-09"),
      },
      stored,
    );
    expect(corrected).toBe("pass_over_house");
    expect(lastRead).toEqual(new Date("2025-01-16"));
  });

  it("won't take a status back on the strength of rows it knows are out of date", () => {
    const bill = {
      billType: "house_bill",
      currentStatus: "passed_bill",
      latestActionDate: new Date("2025-12-09"),
    };
    expect(checkStoredStatus(bill, stored).corrected).toBeNull();
    expect(
      checkStoredStatus(
        { ...bill, latestActionDate: new Date("2025-01-16") },
        stored,
      ).corrected,
    ).toBe("pass_over_house");
  });
});
