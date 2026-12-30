import { describe, expect, it } from "vitest";
import {
  readBillHistory,
  statusFromHistory,
  type ActionRow,
} from "./bill-events";

// The sentences are Congress.gov's own, from bills of the 119th Congress unless
// noted. Where a test strings several bills' together, the dates are made to fit.
// [date, type, text, chamber]
type Row = [string, string, string, string?];

const rows = (list: Row[]): ActionRow[] =>
  list.map(([actionDate, type, text, chamber]) => ({
    actionDate,
    type,
    text,
    chamber: chamber ?? null,
  }));

const read = (billType: string, list: Row[]) =>
  readBillHistory(billType, rows(list));

/** "passed House 2025-07-17" and so on, for comparing whole histories. */
const outline = (billType: string, list: Row[]) =>
  read(billType, list).events.map((e) =>
    [
      e.kind,
      "chamber" in e ? e.chamber : null,
      e.kind === "failed" || e.kind === "law" ? e.how : null,
      e.kind === "passed" && e.amended ? "amended" : null,
      e.date,
    ]
      .filter(Boolean)
      .join(" "),
  );

const INTRODUCED: Row = ["2025-01-03", "IntroReferral", "Introduced in House"];

describe("readBillHistory — sentences that sound like passage and aren't", () => {
  // Each of these once put a dated "Passed House" or "Passed Senate" on a page.
  const notPassage: [string, string, string][] = [
    [
      "H.R. 5658: a new first sponsor",
      "House",
      "ASSUMING FIRST SPONSORSHIP - Ms. Ocasio-Cortez asked unanimous consent that she may hereafter be considered as the first sponsor of H.R. 5658, a bill originally introduced by Representative Sherrill, for the purpose of adding cosponsors and requesting reprintings pursuant to clause 7 of rule XII. Agreed to without objection.",
    ],
    [
      "H.Res. 1100: sent to a committee",
      "House",
      "On motion to refer Agreed to by the Yeas and Nays: 357 - 65, 1 Present (Roll no. 83).",
    ],
    [
      "H.R. 8872: the rule for the bill passed, not the bill",
      "House",
      "Rule H. Res. 1333 passed House.",
    ],
    [
      "S.J.Res. 124: a point of order",
      "Senate",
      "Point of order that the measure is not entitled to expedited procedures under 50 U.S.C. 1546a raised against the measure agreed to in Senate by Yea-Nay Vote. 51 - 47. Record Vote Number: 108.",
    ],
    [
      "S. 4668: taking the bill up",
      "Senate",
      "Motion to proceed to consideration of measure agreed to in Senate by Yea-Nay Vote. 77 - 22. Record Vote Number: 236. (CR S4773-4774)",
    ],
    [
      "S. 4668: ending debate",
      "Senate",
      "Cloture on the measure, as amended, invoked in Senate by Yea-Nay Vote. 74 - 25. Record Vote Number: 243.",
    ],
    [
      "a reconsideration nobody wanted",
      "House",
      "Motion to reconsider laid on the table Agreed to without objection.",
    ],
  ];
  it.each(notPassage)("%s", (_name, chamber, text) => {
    const { events } = read("house_bill", [
      INTRODUCED,
      ["2026-03-04", "Floor", text, chamber],
    ]);
    expect(events.filter((e) => e.kind === "passed")).toEqual([]);
  });
});

describe("readBillHistory — passage", () => {
  it("merges the clerk's row and the Library's row for one vote", () => {
    expect(
      outline("house_bill", [
        INTRODUCED,
        [
          "2025-07-17",
          "Floor",
          "On passage Passed by the Yeas and Nays: 294 - 134 (Roll no. 199).",
          "House",
        ],
        [
          "2025-07-17",
          "Floor",
          "Passed/agreed to in House: On passage Passed by the Yeas and Nays: 294 - 134 (Roll no. 199).",
        ],
      ]),
    ).toEqual(["introduced 2025-01-03", "passed House 2025-07-17"]);
  });

  it("H.Res. 668: adopted by the terms of another resolution", () => {
    expect(
      outline("house_resolution", [
        ["2025-09-02", "IntroReferral", "Submitted in House"],
        [
          "2025-09-03",
          "Floor",
          "Pursuant to the provisions of H. Res. 672, H. Res. 668 is considered passed House. (consideration: CR H3780; text: CR H3780)",
          "House",
        ],
      ]),
    ).toEqual(["introduced 2025-09-02", "passed House 2025-09-03"]);
  });

  it("S. 1318: learns from the next message that the House amended it", () => {
    const list: Row[] = [
      ["2025-04-07", "IntroReferral", "Introduced in Senate"],
      [
        "2025-11-20",
        "Floor",
        "Passed Senate without amendment by Unanimous Consent.",
        "Senate",
      ],
      [
        "2026-04-29",
        "Floor",
        "On passage Passed by the Yeas and Nays: 235 - 191 (Roll no. 142).",
        "House",
      ],
    ];
    const message: Row = [
      "2026-04-29",
      "Floor",
      "Message on House action received in Senate and at desk: House amendment to Senate bill.",
      "Senate",
    ];
    expect(
      statusFromHistory("senate_bill", read("senate_bill", list).events),
    ).toBe("passed_bill");
    expect(
      statusFromHistory(
        "senate_bill",
        read("senate_bill", [...list, message]).events,
      ),
    ).toBe("pass_back_house");
  });
});

describe("readBillHistory — defeats", () => {
  it("H.R. 11244: short of the two-thirds the fast track needs", () => {
    expect(
      outline("house_bill", [
        INTRODUCED,
        ["2026-12-15", "Floor", "Rule H. Res. 1699 failed passage of House."],
        [
          "2026-12-16",
          "Floor",
          "On motion to suspend the rules and pass the bill Failed by the Yeas and Nays: (2/3 required): 205 - 216 (Roll no. 366).",
          "House",
        ],
      ]),
    ).toEqual(["introduced 2025-01-03", "failed House suspension 2026-12-16"]);
  });

  it.each<[string, Row]>([
    [
      "H.Res. 1486: tabled by a vote",
      [
        "2026-09-15",
        "Floor",
        "On motion to table Agreed to by the Yeas and Nays: 232 - 147, 47 Present (Roll no. 298).",
        "House",
      ],
    ],
    [
      "H.Res. 1377: tabled by consent",
      ["2026-09-15", "Floor", "Laid on the table.", "House"],
    ],
    [
      "H.Res. 598: tabled by another resolution",
      [
        "2026-09-15",
        "Floor",
        "Pursuant to the provisions of H. Res. 672, H. Res. 598 is laid on the table.",
        "House",
      ],
    ],
  ])("%s", (_name, row) => {
    const list: Row[] = [
      ["2026-08-24", "IntroReferral", "Submitted in House"],
      row,
    ];
    expect(outline("house_resolution", list)).toEqual([
      "introduced 2026-08-24",
      "failed House tabled 2026-09-15",
    ]);
  });

  it("S.J.Res. 12: set aside once the Senate had passed the House's copy", () => {
    const { events } = read("senate_joint_resolution", [
      ["2025-02-04", "IntroReferral", "Introduced in Senate"],
      [
        "2025-02-26",
        "Floor",
        "Motion to proceed to consideration of measure agreed to in Senate by Yea-Nay Vote. 52 - 47. Record Vote Number: 96. (CR S1391)",
        "Senate",
      ],
      // Congress.gov names no chamber beside this one.
      [
        "2025-02-27",
        "Floor",
        "Indefinitely postponed by Senate by Unanimous Consent.",
      ],
    ]);
    expect(events.at(-1)).toMatchObject({
      kind: "failed",
      chamber: "Senate",
      how: "postponed",
      date: "2025-02-27",
    });
    expect(statusFromHistory("senate_joint_resolution", events)).toBe(
      "fail_originating_senate",
    );
  });

  it("H.R. 1239, 110th Congress: set aside by the Senate, which isn't voted down", () => {
    const { events } = read("house_bill", [
      ["2007-02-28", "IntroReferral", "Introduced in House"],
      [
        "2007-07-23",
        "Floor",
        "On motion to suspend the rules and pass the bill, as amended Agreed to by voice vote. (text as passed in House: CR H8203)",
        "House",
      ],
      [
        "2008-06-11",
        "Floor",
        "Indefinitely postponed by Senate by Unanimous Consent. (consideration: CR S5530)",
      ],
    ]);
    expect(statusFromHistory("house_bill", events)).toBe("pass_over_house");
  });

  it("H.R. 3633: the Senate wouldn't end debate", () => {
    const list: Row[] = [
      INTRODUCED,
      ["2025-07-17", "Floor", "Passed/agreed to in House: On passage Passed."],
      [
        "2026-09-15",
        "Floor",
        "Cloture on the motion to proceed to the measure not invoked in Senate by Yea-Nay Vote. 49 - 50. Record Vote Number: 234. (CR S4706)",
        "Senate",
      ],
    ];
    const status = (l: Row[]) =>
      statusFromHistory("house_bill", read("house_bill", l).events);
    expect(status(list)).toBe("prov_kill_cloturefailed");
    // Taken up after all, as H.R. 5371 and S. 1582 were: back to waiting for
    // the Senate.
    for (const text of [
      "Upon reconsideration, the fifth cloture motion on the motion to proceed to the measure invoked in Senate by Yea-Nay Vote. 60 - 40. Record Vote Number: 610. (CR S8043)",
      "Second cloture motion on the motion to proceed invoked in Senate by Yea-Nay Vote. 66 - 32. Record Vote Number: 262. (CR S2965)",
    ]) {
      expect(status([...list, ["2026-09-30", "Floor", text, "Senate"]])).toBe(
        "pass_over_house",
      );
    }
  });

  it("S. 2882: voted down, then not taken up again", () => {
    const { events } = read("senate_bill", [
      ["2025-09-18", "IntroReferral", "Introduced in Senate"],
      [
        "2025-09-30",
        "Floor",
        "Upon reconsideration, under the order of 9/18/2025, not having achieved 60 votes in the affirmative, failed of passage in Senate by Yea-Nay Vote. 47 - 53. Record Vote Number: 534.",
        "Senate",
      ],
      [
        "2025-10-09",
        "Floor",
        "Third cloture motion on the motion to proceed to the measure not invoked in Senate by Yea-Nay Vote. 47 - 50. Record Vote Number: 557. (CR S7051)",
        "Senate",
      ],
    ]);
    expect(statusFromHistory("senate_bill", events)).toBe(
      "fail_originating_senate",
    );
  });

  it("doesn't take the defeat of something else for the bill's", () => {
    expect(
      outline("house_bill", [
        INTRODUCED,
        [
          "2025-06-25",
          "Floor",
          "On motion to recommit Failed by the Yeas and Nays: 208 - 216 (Roll no. 181).",
          "House",
        ],
        [
          "2026-09-24",
          "Floor",
          "The committee substitute tabled by Voice Vote.",
          "Senate",
        ],
        [
          "2026-12-10",
          "Floor",
          "Rule H. Res. 1692 failed passage of House.",
          "House",
        ],
      ]),
    ).toEqual(["introduced 2025-01-03"]);
  });
});

describe("readBillHistory — settling two versions", () => {
  const amended: Row[] = [
    INTRODUCED,
    [
      "2026-02-09",
      "Floor",
      "Passed/agreed to in House: On motion to suspend the rules and pass the bill, as amended Agreed to by the Yeas and Nays: (2/3 required): 390 - 9 (Roll no. 57).",
    ],
    [
      "2026-03-12",
      "Floor",
      "Passed/agreed to in Senate: Passed Senate with an amendment by Yea-Nay Vote. 89 - 10. Record Vote Number: 53.",
    ],
  ];
  const statusAfter = (...more: Row[]) =>
    statusFromHistory(
      "house_bill",
      read("house_bill", [...amended, ...more]).events,
    );

  it("H.R. 6644: back and forth until one side takes the other's version", () => {
    expect(statusAfter()).toBe("pass_back_senate");
    const houseChanges: Row = [
      "2026-05-20",
      "NotUsed",
      "Resolving differences -- House actions: House agreed to Senate amendment with amendment pursuant to H. Res. 1299",
    ];
    expect(statusAfter(houseChanges)).toBe("pass_back_house");
    const senateChanges: Row = [
      "2026-06-22",
      "ResolvingDifferences",
      "Senate concurred in the House amendment to the Senate amendment with an amendment (SA 5823) by Yea-Nay Vote. 85 - 5. Record Vote Number: 182.",
      "Senate",
    ];
    expect(statusAfter(houseChanges, senateChanges)).toBe("pass_back_senate");
    expect(
      statusAfter(houseChanges, senateChanges, [
        "2026-06-23",
        "ResolvingDifferences",
        "On motion that the House suspend the rules and agree to the Senate amendment to the House amendment to the Senate amendment Agreed to by the Yeas and Nays: (2/3 required): 358 - 32 (Roll no. 224).",
        "House",
      ]),
    ).toBe("passed_bill");
  });

  it("H.R. 4931: the House votes the Senate's version down", () => {
    expect(
      statusAfter([
        "2026-12-16",
        "ResolvingDifferences",
        "On motion that the House suspend the rules and agree to the Senate amendment Failed by the Yeas and Nays: (2/3 required): 216 - 208 (Roll no. 373).",
        "House",
      ]),
    ).toBe("prov_kill_pingpongfail");
  });

  it("H.R. 3944: asking for a conference settles nothing", () => {
    expect(
      statusAfter(
        [
          "2026-04-10",
          "ResolvingDifferences",
          "On motion that the House disagree to the Senate amendment, and request a conference Agreed to by voice vote.",
          "House",
        ],
        [
          "2026-04-11",
          "ResolvingDifferences",
          "On motion that the House instruct conferees Failed by the Yeas and Nays: 211 - 213 (Roll no. 263).",
          "House",
        ],
      ),
    ).toBe("pass_back_senate");
  });

  it("a conference report needs both chambers (S. 3149, 94th Congress)", () => {
    const senate: Row = [
      "2026-04-20",
      "ResolvingDifferences",
      "Conference report agreed to in Senate: Senate agreed to conference report, roll call #656 (73-6).",
    ];
    const house: Row = [
      "2026-04-22",
      "ResolvingDifferences",
      "House agreed to conference report, roll call #820 (360-35).",
      "House",
    ];
    expect(statusAfter(senate)).toBe("pass_back_senate");
    expect(statusAfter(senate, house)).toBe("passed_bill");
  });
});

describe("readBillHistory — laws and vetoes", () => {
  const cleared: Row[] = [
    INTRODUCED,
    [
      "2026-12-01",
      "Floor",
      "Passed House: On motion to suspend the rules and pass the bill, as amended Agreed to by the Yeas and Nays: (2/3 required): 419 - 4 (Roll no. 333).",
    ],
    [
      "2026-12-02",
      "Floor",
      "Passed/agreed to in Senate: Passed Senate without amendment by Unanimous Consent.",
    ],
    ["2026-12-04", "President", "Presented to President."],
    ["2026-12-04", "Floor", "Presented to President.", "House"],
  ];
  const veto: Row[] = [
    ["2026-12-16", "President", "Vetoed by President."],
    ["2026-12-16", "President", "Vetoed by President."],
    [
      "2026-12-17",
      "Veto",
      "The Chair laid before the House the veto message from the President.",
      "House",
    ],
  ];

  it("H.R. 185: one veto however often the log mentions it, then a law by override", () => {
    expect(
      outline("house_bill", [
        ...cleared,
        ...veto,
        [
          "2026-12-17",
          "Veto",
          "Passed House over veto Two-thirds of the Members present having voted in the affirmative the bill is passed, the objections of the President to the contrary notwithstanding. Passed by the Yeas and Nays: (2/3 required): 415 - 5 (Roll no. 379).",
        ],
        [
          "2026-12-17",
          "Veto",
          "Passed Senate over veto: Passed Senate over veto by Yea-Nay Vote. 98 - 1. Record Vote Number: 316.",
        ],
        ["2026-12-17", "BecameLaw", "Became Public Law No: 119-164."],
        ["2026-12-17", "President", "Became Public Law No: 119-164."],
      ]),
    ).toEqual([
      "introduced 2025-01-03",
      "passed House amended 2026-12-01",
      "passed Senate 2026-12-02",
      "presented 2026-12-04",
      "vetoed 2026-12-16",
      "override House 2026-12-17",
      "override Senate 2026-12-17",
      "law override 2026-12-17",
    ]);
  });

  it("H.R. 131: an override that failed", () => {
    const { events } = read("house_bill", [
      ...cleared,
      ...veto,
      [
        "2026-12-20",
        "Veto",
        "Failed of passage in House over veto On passage, the objections of the President to the contrary notwithstanding Failed by the Yeas and Nays: (2/3 required): 248 - 177, 1 Present (Roll no. 9).",
      ],
    ]);
    expect(statusFromHistory("house_bill", events)).toBe(
      "vetoed_override_fail_originating_house",
    );
  });

  it("H.R. 6644: a law the President left unsigned", () => {
    expect(
      outline("house_bill", [
        ...cleared,
        ["2026-12-15", "BecameLaw", "Became Public Law No: 119-101."],
        [
          "2026-12-15",
          "President",
          "Sent to Archivist of the United States unsigned.",
        ],
      ]).at(-1),
    ).toBe("law unsigned 2026-12-15");
  });

  it("reads laws from before 1981, whose rows don't say 'Became'", () => {
    // H.R. 8658 of the 93rd, and a private law of the same Congress.
    for (const text of ["Public law 93-44.", "Private Law 93-8."]) {
      const { events } = read("house_bill", [["1973-06-18", "Floor", text]]);
      expect(statusFromHistory("house_bill", events)).toBe("enacted_signed");
    }
  });

  it("H.R. 2280: nothing reaches the President without passing Congress", () => {
    expect(
      outline("house_bill", [
        INTRODUCED,
        ["2026-12-18", "Floor", "Presented to President.", "House"],
      ]),
    ).toEqual(["introduced 2025-01-03"]);
  });
});

describe("readBillHistory — how much of the log we have", () => {
  it("is complete once it reaches the introduction", () => {
    expect(read("house_bill", [INTRODUCED]).complete).toBe(true);
    expect(
      read("house_resolution", [
        ["2025-09-02", "IntroReferral", "Submitted in House"],
      ]).complete,
    ).toBe(true);
    // An appropriations bill starts in committee, with no sponsor to introduce it.
    expect(
      read("house_bill", [
        [
          "2025-06-12",
          "Committee",
          "The House Committee on Appropriations reported an original measure, H. Rept. 119-161, by Mr. Carter (TX).",
          "House",
        ],
      ]).complete,
    ).toBe(true);
    expect(
      read("house_bill", [
        ["2025-01-03", "IntroReferral", "Referred to the House Committee."],
      ]).complete,
    ).toBe(false);
  });

  it("takes dates as Congress.gov gives them or as we store them", () => {
    const [event] = readBillHistory("house_bill", [
      {
        actionDate: new Date("2025-01-03T00:00:00Z"),
        text: "Introduced in House",
        type: "IntroReferral",
        chamber: null,
      },
    ]).events;
    expect(event.date).toBe("2025-01-03");
  });

  it("puts same-day events in the order they must have happened", () => {
    expect(
      outline("house_bill", [
        ["2025-11-12", "President", "Signed by President."],
        [
          "2025-11-12",
          "ResolvingDifferences",
          "On motion that the House agree to the Senate amendment Agreed to by the Yeas and Nays: 222 - 209 (Roll no. 285).",
          "House",
        ],
        ["2025-11-12", "Floor", "Presented to President.", "House"],
        ["2025-11-12", "IntroReferral", "Introduced in House"],
      ]),
    ).toEqual([
      "introduced 2025-11-12",
      "accepted House 2025-11-12",
      "presented 2025-11-12",
      "law signed 2025-11-12",
    ]);
  });
});
