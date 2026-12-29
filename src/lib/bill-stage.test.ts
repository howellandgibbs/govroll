import { describe, expect, it } from "vitest";
import { getBillStage, momentumToShow, routeDots } from "./bill-stage";

type Action = Parameters<typeof getBillStage>[1][number];
type Version = Parameters<typeof getBillStage>[2][number];

const NOW = new Date("2026-12-28T19:00:00Z");
const TITLE = "To amend title 5, United States Code.";

/** The stage of a bill whose actions we're up to date with. */
function stage(
  billType: string,
  currentStatus: string,
  actions: Action[],
  {
    title = TITLE,
    versions = [],
    now = NOW,
    congress = 119,
  }: {
    title?: string;
    versions?: Version[];
    now?: Date;
    congress?: number;
  } = {},
) {
  return getBillStage(
    {
      billType,
      title,
      currentStatus,
      congressNumber: congress,
      latestActionDate: null,
    },
    actions,
    versions,
    now,
  );
}

// [date, type, text, chamber], in Congress.gov's words.
const rows = (list: [string, string, string, string?][]): Action[] =>
  list.map(([date, actionType, text, chamber]) => ({
    actionDate: new Date(`${date}T00:00:00Z`),
    actionType,
    text,
    chamber: chamber ?? null,
  }));

/** "Passed House, completed, 2025-07-17" for each stop. */
const stops = (s: ReturnType<typeof stage>) =>
  s.steps.map((x) =>
    [x.label, x.status, x.date?.slice(0, 10)].filter(Boolean).join(", "),
  );

// Reproduces the production state of S. 1884 (bill 11315) on 2026-04-17:
// the DB still carries currentStatus="passed_bill" but the ingested actions
// include both a "Became Public Law..." and a "Signed by President." row
// dated 2026-04-13. Congress.gov returns actionType="President" for these.
const signedBillActions = [
  {
    actionDate: new Date("2025-05-22T00:00:00Z"),
    chamber: "Senate",
    text: "Read twice and referred to the Committee on the Judiciary.",
    actionType: "IntroReferral",
  },
  {
    actionDate: new Date("2025-05-22T00:00:00Z"),
    chamber: null,
    text: "Introduced in Senate",
    actionType: "IntroReferral",
  },
  {
    actionDate: new Date("2025-11-18T00:00:00Z"),
    chamber: "Senate",
    text: "Committee on the Judiciary. Reported by Senator Grassley with amendments. Without written report.",
    actionType: "Committee",
  },
  {
    actionDate: new Date("2025-12-10T00:00:00Z"),
    chamber: "Senate",
    text: "Passed Senate with amendments by Unanimous Consent.",
    actionType: "Floor",
  },
  {
    actionDate: new Date("2026-03-16T00:00:00Z"),
    chamber: "House",
    text: "On motion to suspend the rules and pass the bill Agreed to by voice vote.",
    actionType: "Floor",
  },
  {
    actionDate: new Date("2026-04-02T00:00:00Z"),
    chamber: "House",
    text: "Presented to President.",
    actionType: "Floor",
  },
  {
    actionDate: new Date("2026-04-13T00:00:00Z"),
    chamber: null,
    text: "Became Public Law No: 119-82.",
    actionType: "President",
  },
  {
    actionDate: new Date("2026-04-13T00:00:00Z"),
    chamber: null,
    text: "Signed by President.",
    actionType: "President",
  },
];

describe("getBillStage — a law whose stored status is stale", () => {
  const law = stage("senate_bill", "passed_bill", signedBillActions);

  it("collapses Became-Public-Law and Signed-by-President into a single Signed into Law step", () => {
    const signed = law.steps.filter((s) => s.label === "Signed into Law");
    expect(signed).toHaveLength(1);
    expect(signed[0].status).toBe("completed");
  });

  it("does not append a Presidential-signature future step when actions show the bill was signed", () => {
    const labels = law.steps.map((s) => s.label);
    expect(labels).not.toContain("Presidential signature");
    expect(labels).not.toContain("Become Law");
  });

  it("marks the Signed into Law step as the terminal completed step (no lingering current/upcoming)", () => {
    const last = law.steps[law.steps.length - 1];
    expect(last.label).toBe("Signed into Law");
    expect(last.status).toBe("completed");
    expect(law.steps.every((s) => s.status === "completed")).toBe(true);
  });

  it("recognizes Congress.gov 'President' actionType as a signing action (not only 'BecameLaw')", () => {
    const { steps } = stage(
      "senate_bill",
      "passed_bill",
      rows([
        [
          "2026-01-01",
          "IntroReferral",
          "Read twice and referred to the Committee on the Judiciary.",
          "Senate",
        ],
        [
          "2026-02-01",
          "Floor",
          "Passed Senate by Unanimous Consent.",
          "Senate",
        ],
        [
          "2026-03-01",
          "Floor",
          "On passage Passed without objection.",
          "House",
        ],
        ["2026-04-01", "President", "Became Public Law No: 119-99."],
      ]),
    );
    expect(steps.some((s) => s.label === "Signed into Law")).toBe(true);
  });

  it("promotes passed_bill to enacted_signed when actions include a signing action", () => {
    expect(law.status).toBe("enacted_signed");
  });

  it("leaves passed_bill unchanged when no signing action exists yet", () => {
    const unsigned = stage(
      "senate_bill",
      "passed_bill",
      signedBillActions.filter((a) => a.actionType !== "President"),
    );
    expect(unsigned.status).toBe("passed_bill");
    expect(unsigned.explanation.detail).toMatch(/President/);
  });
});

const INTRODUCED: [string, string, string] = [
  "2025-05-29",
  "IntroReferral",
  "Introduced in House",
];
const PASSED_HOUSE: [string, string, string] = [
  "2025-07-17",
  "Floor",
  "Passed/agreed to in House: On passage Passed by the Yeas and Nays: 294 - 134 (Roll no. 199).",
];

describe("getBillStage — what the page used to get wrong", () => {
  it("H.R. 185: one veto, then a law over it", () => {
    const s = stage(
      "house_bill",
      "enacted_signed",
      rows([
        ["2025-01-03", "IntroReferral", "Introduced in House"],
        [
          "2026-12-01",
          "Floor",
          "On motion to suspend the rules and pass the bill, as amended Agreed to by the Yeas and Nays: (2/3 required): 419 - 4 (Roll no. 333).",
          "House",
        ],
        [
          "2026-12-02",
          "Floor",
          "Passed Senate without amendment by Unanimous Consent.",
          "Senate",
        ],
        ["2026-12-04", "President", "Presented to President."],
        ["2026-12-16", "President", "Vetoed by President."],
        [
          "2026-12-17",
          "Veto",
          "The Chair laid before the House the veto message from the President.",
          "House",
        ],
        [
          "2026-12-17",
          "Veto",
          "Passed House over veto Two-thirds of the Members present having voted in the affirmative the bill is passed, the objections of the President to the contrary notwithstanding. Passed by the Yeas and Nays: (2/3 required): 415 - 5 (Roll no. 379).",
        ],
        [
          "2026-12-17",
          "Veto",
          "Veto message received in Senate. Ordered held at the desk.",
          "Senate",
        ],
        [
          "2026-12-17",
          "Veto",
          "Passed Senate over veto by Yea-Nay Vote. 98 - 1. Record Vote Number: 316.",
          "Senate",
        ],
        ["2026-12-17", "BecameLaw", "Became Public Law No: 119-164."],
      ]),
    );
    expect(stops(s)).toEqual([
      "Introduced in House, completed, 2025-01-03",
      "Passed House, completed, 2026-12-01",
      "Passed Senate, completed, 2026-12-02",
      "Vetoed, completed, 2026-12-16",
      "Became Law over veto, completed, 2026-12-17",
    ]);
    expect(s.explanation.headline).toBe("Enacted — veto overridden");
  });

  it("H.Res. 1486: tabled, which isn't passed", () => {
    const s = stage(
      "house_resolution",
      "introduced",
      rows([
        ["2026-08-24", "IntroReferral", "Submitted in House"],
        [
          "2026-09-15",
          "Floor",
          "On motion to table Agreed to by the Yeas and Nays: 232 - 147, 47 Present (Roll no. 298).",
          "House",
        ],
      ]),
    );
    expect(stops(s)).toEqual([
      "Introduced in House, completed, 2026-08-24",
      "Tabled in House, failed, 2026-09-15",
    ]);
    expect(s.explanation.headline).toBe("Tabled in the House");
  });

  it("S.J.Res. 12: set aside, which isn't waiting for a vote", () => {
    const s = stage(
      "senate_joint_resolution",
      "introduced",
      rows([
        ["2025-02-04", "IntroReferral", "Introduced in Senate"],
        [
          "2025-02-27",
          "Floor",
          "Indefinitely postponed by Senate by Unanimous Consent.",
        ],
      ]),
    );
    expect(stops(s)).toEqual([
      "Introduced in Senate, completed, 2025-02-04",
      "Set aside in Senate, failed, 2025-02-27",
    ]);
    expect(s.explanation).toEqual({
      headline: "Set Aside in the Senate",
      detail:
        "The Senate set this joint resolution aside without a vote on the joint resolution itself, which ends it.",
    });
  });

  it("H.R. 5658: a new sponsor, which isn't passed either", () => {
    const s = stage(
      "house_bill",
      "pass_over_house",
      rows([
        INTRODUCED,
        [
          "2026-02-04",
          "Floor",
          "ASSUMING FIRST SPONSORSHIP - Ms. Ocasio-Cortez asked unanimous consent that she may hereafter be considered as the first sponsor of H.R. 5658, a bill originally introduced by Representative Sherrill, for the purpose of adding cosponsors and requesting reprintings pursuant to clause 7 of rule XII. Agreed to without objection.",
          "House",
        ],
      ]),
    );
    expect(s.status).toBe("introduced");
    expect(stops(s)).toEqual([
      "Introduced in House, completed, 2025-05-29",
      "House vote, current",
      "Become Law, upcoming",
    ]);
  });

  it("H.R. 4931: says who voted the changes down", () => {
    const s = stage(
      "house_bill",
      "passed_bill",
      rows([
        INTRODUCED,
        PASSED_HOUSE,
        [
          "2026-12-07",
          "Floor",
          "Passed Senate with an amendment by Unanimous Consent.",
          "Senate",
        ],
        [
          "2026-12-16",
          "ResolvingDifferences",
          "On motion that the House suspend the rules and agree to the Senate amendment Failed by the Yeas and Nays: (2/3 required): 216 - 208 (Roll no. 373).",
          "House",
        ],
      ]),
    );
    expect(stops(s).slice(-2)).toEqual([
      "Passed Senate (with changes), completed, 2026-12-07",
      "House rejected changes, failed, 2026-12-16",
    ]);
    expect(s.explanation.headline).toBe("House Rejected Changes");
  });

  it("H.R. 3944: a conference is what it's waiting for", () => {
    const s = stage(
      "house_bill",
      "pass_back_senate",
      rows([
        INTRODUCED,
        PASSED_HOUSE,
        [
          "2025-08-01",
          "Floor",
          "Passed Senate under the order of 8/1/2025, having achieved 60 votes in the affirmative, with an amendment by Yea-Nay Vote. 87 - 9. Record Vote Number: 480.",
          "Senate",
        ],
        [
          "2025-09-10",
          "ResolvingDifferences",
          "On motion that the House disagree to the Senate amendment, and request a conference Agreed to by voice vote.",
          "House",
        ],
      ]),
    );
    expect(stops(s).slice(-3)).toEqual([
      "House asked for a conference, completed, 2025-09-10",
      "Conference, current",
      "Become Law, upcoming",
    ]);
    expect(s.explanation.detail).toMatch(
      /The House has asked for a conference/,
    );
  });

  it("a finished concurrent resolution has nothing left to do", () => {
    // S.Con.Res. 33, whose page said it was waiting for the President.
    const s = stage(
      "senate_concurrent_resolution",
      "passed_bill",
      rows([
        ["2026-04-21", "IntroReferral", "Submitted in Senate"],
        [
          "2026-04-23",
          "Floor",
          "Resolution agreed to in Senate with an amendment by Yea-Nay Vote. 50 - 48. Record Vote Number: 105. (text: CR S1918-1924)",
          "Senate",
        ],
        [
          "2026-04-29",
          "Floor",
          "On agreeing to the resolution Agreed to by the Yeas and Nays: 215 - 211, 1 Present (Roll no. 143). (text: CR H3147-3146)",
          "House",
        ],
      ]),
    );
    expect(s.status).toBe("passed_concurrentres");
    expect(s.steps.every((x) => x.status === "completed")).toBe(true);
  });
});

describe("getBillStage — when the Congress ends", () => {
  const afterwards = new Date("2027-01-03T17:00:00Z");

  it("stops a bill there, and has no next step", () => {
    const list = rows([INTRODUCED, PASSED_HOUSE]);
    const before = stage("house_bill", "pass_over_house", list, {
      now: new Date("2027-01-03T16:59:00Z"),
    });
    expect(before.endedOn).toBeNull();
    expect(stops(before).at(-2)).toBe("Senate consideration, current");

    const after = stage("house_bill", "pass_over_house", list, {
      now: afterwards,
    });
    expect(after.endedOn).toEqual(afterwards);
    expect(stops(after)).toEqual([
      "Introduced in House, completed, 2025-05-29",
      "Passed House, completed, 2025-07-17",
      "Congress ended, failed, 2027-01-03",
    ]);
    expect(after.explanation.detail).toBe(
      "The House passed this bill, but the Senate didn't before that Congress ended.",
    );
  });

  it("gives the President time to sign the last ones", () => {
    const list = rows([
      INTRODUCED,
      PASSED_HOUSE,
      [
        "2026-12-20",
        "Floor",
        "Passed Senate without amendment by Unanimous Consent.",
        "Senate",
      ],
      ["2026-12-30", "Floor", "Presented to President.", "House"],
    ]);
    const at = (now: string) =>
      stage("house_bill", "passed_bill", list, { now: new Date(now) });
    expect(at("2027-01-09T00:00:00Z").endedOn).toBeNull();
    expect(at("2027-03-01T00:00:00Z").endedOn).toEqual(afterwards);
  });

  it("doesn't wait for a signature once the President's time is up", () => {
    const list = rows([
      INTRODUCED,
      PASSED_HOUSE,
      [
        "2026-12-10",
        "Floor",
        "Passed Senate without amendment by Unanimous Consent.",
        "Senate",
      ],
      ["2026-12-18", "Floor", "Presented to President.", "House"],
    ]);
    const at = (now: string) =>
      stage("house_bill", "passed_bill", list, { now: new Date(now) });
    // Its last day, Dec 30, ends in Washington at 05:00 UTC.
    const before = at("2026-12-31T04:59:00Z");
    expect(before.steps.at(-2)).toMatchObject({
      label: "Presidential signature",
      status: "current",
    });
    expect(before.explanation.detail).toContain(
      "The President has until Dec 30, 2026, to sign or veto it.",
    );
    const after = at("2026-12-31T05:01:00Z");
    expect(after.steps.at(-1)).toMatchObject({
      label: "President's decision",
      status: "current",
    });
    expect(after.explanation.detail).toContain(
      "The deadline to sign or veto it was Dec 30, 2026, and we don't have the outcome yet.",
    );
  });

  it("leaves a finished measure alone, and one already voted down", () => {
    expect(
      stage("senate_bill", "enacted_signed", signedBillActions, {
        now: afterwards,
      }).endedOn,
    ).toBeNull();
    const failed = stage(
      "house_bill",
      "introduced",
      rows([
        INTRODUCED,
        [
          "2026-12-16",
          "Floor",
          "On passage Failed by the Yeas and Nays: 204 - 216 (Roll no. 188).",
          "House",
        ],
      ]),
      { now: afterwards },
    );
    expect(stops(failed).at(-1)).toBe("Failed in House, failed, 2026-12-16");
  });
});

describe("getBillStage — proposed constitutional amendments", () => {
  const title =
    "Proposing an amendment to the Constitution of the United States requiring a balanced budget for the Federal Government.";
  // H.J.Res. 139 of the 119th.
  const FILED: [string, string, string, string?][] = [
    ["2026-01-09", "IntroReferral", "Introduced in House"],
    [
      "2026-01-09",
      "IntroReferral",
      "Referred to the House Committee on the Judiciary.",
      "House",
    ],
  ];
  const REPORTED: [string, string, string, string?][] = [
    [
      "2026-02-25",
      "Committee",
      "Reported by the Committee on Judiciary. H. Rept. 119-520.",
      "House",
    ],
    [
      "2026-02-25",
      "Calendars",
      "Placed on the House Calendar, Calendar No. 63.",
      "House",
    ],
  ];
  const LOST: [string, string, string, string?] = [
    "2026-03-18",
    "Floor",
    "On motion to suspend the rules and pass the resolution Failed by the Yeas and Nays: (2/3 required): 211 - 207 (Roll no. 95).",
    "House",
  ];
  // The House's words are from H.J.Res. 4 of the 108th. The Senate's vote is made
  // up: both chambers last passed an amendment in 1978.
  const PASSED_HOUSE_BY_TWO_THIRDS: [string, string, string, string?] = [
    "2026-03-18",
    "Floor",
    "Passed/agreed to in House: On passage Passed by the Yeas and Nays: (2/3 required): 300 - 125 (Roll no. 234).",
  ];
  const PASSED_SENATE: [string, string, string, string?] = [
    "2026-12-20",
    "Floor",
    "Passed Senate without amendment by Yea-Nay Vote. 67 - 33. Record Vote Number: 700.",
    "Senate",
  ];
  const at = (
    list: [string, string, string, string?][],
    currentStatus: string,
    options: Parameters<typeof stage>[3] = {},
  ) =>
    stage("house_joint_resolution", currentStatus, rows(list), {
      title,
      ...options,
    });
  const afterwards = new Date("2027-01-04T18:00:00Z");

  it("leads to the states, by a vote of two-thirds in each chamber", () => {
    const filed = at(FILED, "introduced");
    expect(stops(filed)).toEqual([
      "Introduced in House, completed, 2026-01-09",
      "House vote, current",
      "Ratification by 38 states, upcoming",
    ]);
    expect(filed.steps[1].description).toBe(
      "Awaiting a vote in the House, where it needs two-thirds",
    );
    expect(filed.steps[2].description).toBe(
      "It becomes part of the Constitution if 38 of the 50 ratify it",
    );

    expect(stops(at([...FILED, ...REPORTED], "introduced"))).toEqual([
      "Introduced in House, completed, 2026-01-09",
      "Reported by Committee, completed, 2026-02-25",
      "House vote, current",
      "Ratification by 38 states, upcoming",
    ]);

    const over = at([...FILED, PASSED_HOUSE_BY_TWO_THIRDS], "pass_over_house");
    expect(stops(over)).toEqual([
      "Introduced in House, completed, 2026-01-09",
      "Passed House, completed, 2026-03-18",
      "Senate consideration, current",
      "Ratification by 38 states, upcoming",
    ]);
    expect(over.steps[2].description).toBe(
      "Being considered by the Senate, where it needs two-thirds",
    );
  });

  it("is with the states once both chambers have passed it", () => {
    const list = [...FILED, PASSED_HOUSE_BY_TWO_THIRDS, PASSED_SENATE];
    // The states' time to ratify it doesn't end with the Congress.
    for (const now of [NOW, afterwards, new Date("2031-06-01T00:00:00Z")]) {
      const passed = at(list, "introduced", { now });
      expect(passed.status).toBe("passed_bill");
      expect(passed.endedOn).toBeNull();
      expect(stops(passed)).toEqual([
        "Introduced in House, completed, 2026-01-09",
        "Passed House, completed, 2026-03-18",
        "Passed Senate, completed, 2026-12-20",
        "Ratification by 38 states, current",
      ]);
      expect(passed.explanation.detail).toContain(
        "It goes to the states, not the President",
      );
    }
    expect(
      routeDots(
        { billType: "house_joint_resolution", title },
        at(list, "introduced", { now: afterwards }),
      ),
    ).toEqual(["cleared", "cleared", "cleared", "cleared", "current"]);
    // Without its log, the route says the same.
    expect(stops(at([], "passed_bill", { now: afterwards }))).toEqual([
      "Introduced, completed",
      "Reported by Committee, completed",
      "Passed House, completed",
      "Passed Senate, completed",
      "Ratification by 38 states, current",
    ]);
  });

  it("fell short of two-thirds, in either chamber and any kind of vote", () => {
    const lost = at([...FILED, ...REPORTED, LOST], "introduced");
    expect(stops(lost)).toEqual([
      "Introduced in House, completed, 2026-01-09",
      "Reported by Committee, completed, 2026-02-25",
      "House vote fell short, failed, 2026-03-18",
    ]);
    expect(lost.steps[2].description).toBe("It needed two-thirds of the vote");
    expect(lost.explanation.detail).toMatch(
      /The House could vote on it again, but it would need two-thirds then too\.$/,
    );

    // H.J.Res. 88 of the 109th, which got a majority.
    const regular = stage(
      "house_joint_resolution",
      "introduced",
      rows([
        ["2006-06-06", "IntroReferral", "Introduced in House"],
        [
          "2006-07-18",
          "Floor",
          "On passage Failed by the Yeas and Nays: (2/3 required): 236 - 187, 1 Present (Roll no. 378). (text: CR H5297)",
          "House",
        ],
      ]),
      { title: "Marriage Protection Amendment", congress: 109 },
    );
    expect(stops(regular).at(-1)).toBe(
      "House vote fell short, failed, 2006-07-18",
    );

    // S.J.Res. 12 of the 109th, one vote short.
    const senate = stage(
      "senate_joint_resolution",
      "introduced",
      rows([
        ["2005-04-14", "IntroReferral", "Introduced in Senate"],
        [
          "2006-06-27",
          "Floor",
          "Failed of passage in Senate by Yea-Nay Vote. 66 - 34. Record Vote Number: 189.",
          "Senate",
        ],
      ]),
      { title, congress: 109 },
    );
    expect(stops(senate).at(-1)).toBe(
      "Senate vote fell short, failed, 2006-06-27",
    );
    expect(senate.explanation.headline).toBe("Senate Vote Fell Short");
  });

  it("can be blocked before its vote, as a bill can", () => {
    // S.J.Res. 1 of the 109th.
    const blocked = stage(
      "senate_joint_resolution",
      "introduced",
      rows([
        ["2005-01-24", "IntroReferral", "Introduced in Senate"],
        [
          "2006-06-07",
          "Floor",
          "Cloture on the motion to proceed not invoked in Senate by Yea-Nay Vote. 49 - 48. Record Vote Number: 163.",
          "Senate",
        ],
      ]),
      { title: "Marriage Protection Amendment", congress: 109 },
    );
    expect(stops(blocked).at(-1)).toBe("Blocked in Senate, failed, 2006-06-07");
  });

  it("ends with its Congress until both chambers have passed it", () => {
    expect(stops(at(FILED, "introduced", { now: afterwards }))).toEqual([
      "Introduced in House, completed, 2026-01-09",
      "Congress ended, failed, 2027-01-03",
    ]);
    const over = at([...FILED, PASSED_HOUSE_BY_TWO_THIRDS], "introduced", {
      now: afterwards,
    });
    expect(stops(over).at(-1)).toBe("Congress ended, failed, 2027-01-03");
    expect(over.explanation.detail).toBe(
      "The House passed this proposed constitutional amendment, but the Senate didn't before that Congress ended.",
    );
  });

  it("changes nothing for an ordinary joint resolution", () => {
    const disapproval = {
      title:
        "Providing for congressional disapproval under chapter 8 of title 5, United States Code, of the rule submitted by the Environmental Protection Agency.",
    };
    const filed = at(FILED, "introduced", disapproval);
    expect(stops(filed)).toEqual([
      "Introduced in House, completed, 2026-01-09",
      "House vote, current",
      "Become Law, upcoming",
    ]);
    expect(filed.steps[1].description).toBe("Awaiting a vote in the House");
    expect(filed.explanation.detail).toBe(
      "This joint resolution has been filed and is working its way through Congress. It will need to pass both the House and the Senate, then be signed by the President to become law.",
    );

    const lost = at([...FILED, LOST], "introduced", disapproval);
    expect(stops(lost).at(-1)).toBe(
      "Fast-track vote failed, failed, 2026-03-18",
    );
    expect(lost.explanation.detail).toMatch(
      /It could still be brought up under normal procedures\.$/,
    );
  });
});

describe("momentumToShow", () => {
  const bill = { billType: "house_bill", title: TITLE };
  const dead = { momentumTier: "DEAD", deathReason: "CONGRESS_ENDED" };

  it("never calls a law dead", () => {
    // H.R. 3684 of the 117th, the infrastructure law, scored while it was still
    // stored as introduced.
    expect(
      momentumToShow(
        { ...bill, currentStatus: "enacted_signed", ...dead },
        { status: "enacted_signed", endedOn: null },
      ),
    ).toEqual({ tier: null, deathReason: null });
  });

  it("drops a momentum worked out from a status the log has corrected", () => {
    expect(
      momentumToShow(
        {
          ...bill,
          currentStatus: "introduced",
          momentumTier: "DORMANT",
          deathReason: null,
        },
        { status: "pass_over_house", endedOn: null },
      ),
    ).toEqual({ tier: null, deathReason: null });
  });

  it("closes a bill when its Congress ends, before the job gets to it", () => {
    const endedOn = new Date("2027-01-03T17:00:00Z");
    const live = { momentumTier: "ADVANCING", deathReason: null };
    expect(
      momentumToShow(
        { ...bill, currentStatus: "pass_over_house", ...live },
        { status: "pass_over_house", endedOn },
      ),
    ).toEqual({ tier: "DEAD", deathReason: "CONGRESS_ENDED" });
    expect(
      momentumToShow(
        { ...bill, currentStatus: "vetoed_pocket", ...live },
        { status: "vetoed_pocket", endedOn },
      ),
    ).toEqual({ tier: "DEAD", deathReason: "VETOED" });
  });

  it("adds nothing to a measure its chamber has ended", () => {
    // H.Res. 1486, tabled in September 2026. The banner said "It may still
    // move", and from January would have blamed the end of its Congress.
    const status = "fail_originating_house";
    for (const endedOn of [null, new Date("2027-01-03T17:00:00Z")]) {
      for (const momentumTier of ["ACTIVE", "STALLED", "DEAD"]) {
        expect(
          momentumToShow(
            { ...bill, currentStatus: status, momentumTier, deathReason: null },
            { status, endedOn },
          ),
        ).toEqual({ tier: null, deathReason: null });
      }
    }
  });

  it("says nothing of an amendment that's with the states", () => {
    // The scoring job takes the end of its Congress for the end of it.
    expect(
      momentumToShow(
        {
          billType: "senate_joint_resolution",
          title:
            "A joint resolution proposing an amendment to the Constitution of the United States relative to equal rights for men and women.",
          currentStatus: "passed_bill",
          ...dead,
        },
        { status: "passed_bill", endedOn: null },
      ),
    ).toEqual({ tier: null, deathReason: null });
  });

  it("otherwise shows what's stored", () => {
    expect(
      momentumToShow(
        { ...bill, currentStatus: "introduced", ...dead },
        { status: "introduced", endedOn: null },
      ),
    ).toEqual({ tier: "DEAD", deathReason: "CONGRESS_ENDED" });
  });
});

describe("getBillStage — when the log is missing or short", () => {
  it("falls back to the route without dates", () => {
    const s = stage("house_bill", "pass_over_house", []);
    expect(s.status).toBe("pass_over_house");
    expect(s.steps.length).toBeGreaterThan(2);
    expect(s.steps.every((x) => x.date === undefined)).toBe(true);
  });

  it("does the same for an old law whose stored actions stop at its introduction", () => {
    const s = stage(
      "house_bill",
      "enacted_signed",
      rows([["1989-06-23", "IntroReferral", "Introduced in House"]]),
      { congress: 101 },
    );
    expect(s.status).toBe("enacted_signed");
    expect(s.endedOn).toBeNull();
    expect(s.steps.every((x) => x.status === "completed")).toBe(true);
    expect(s.steps.every((x) => x.date === undefined)).toBe(true);
  });

  it("shows a defeat GovTrack recorded that the log doesn't describe", () => {
    const s = stage(
      "house_bill",
      "fail_second_senate",
      rows([
        ["2009-02-01", "IntroReferral", "Introduced in House"],
        [
          "2009-03-01",
          "Floor",
          "Passed/agreed to in House: On passage Passed.",
        ],
      ]),
      { congress: 111 },
    );
    expect(stops(s)).toEqual([
      "Introduced in House, completed, 2009-02-01",
      "Passed House, completed, 2009-03-01",
      "Failed in the Senate, failed",
    ]);
  });
});

describe("getBillStage — change summaries", () => {
  const version = (versionCode: string, changeSummary: string): Version => ({
    versionCode,
    changeSummary,
    isSubstantive: true,
  });

  it("hangs each on the step that made the text, and only there", () => {
    const list = rows([
      INTRODUCED,
      PASSED_HOUSE,
      [
        "2025-08-01",
        "Floor",
        "Passed Senate with an amendment by Yea-Nay Vote. 87 - 9. Record Vote Number: 480.",
        "Senate",
      ],
    ]);
    const { steps } = stage("house_bill", "pass_back_senate", list, {
      versions: [
        version("ih", "Initial version of the bill as introduced."),
        version("eh", "Added a sunset date."),
        version("eas", "Dropped the sunset date."),
        // Text the log has no step for: it can't have been enrolled yet.
        version("rs", "Reworded section 2."),
      ],
    });
    expect(
      steps.filter((s) => s.detail).map((s) => [s.label, s.detail]),
    ).toEqual([
      ["Passed House", "Added a sunset date."],
      ["Passed Senate (with changes)", "Dropped the sunset date."],
    ]);
  });
});

describe("routeDots", () => {
  // x cleared, G gold, o ahead, . never reached
  const draw = (
    billType: string,
    s: Parameters<typeof routeDots>[1],
    title = TITLE,
  ) =>
    routeDots({ billType, title }, s)
      .map((d) => ({ cleared: "x", current: "G", ahead: "o", dead: "." })[d])
      .join("");

  const ENDED = new Date("2027-01-03T17:00:00Z");
  const steps = stage(
    "house_bill",
    "introduced",
    rows([["2026-03-03", "IntroReferral", "Introduced in House"]]),
  ).steps;
  const dots = (billType: string, status: string, endedOn: Date | null) =>
    draw(billType, { status, steps, endedOn });

  it.each([
    ["house_bill", "introduced", "Gooooo", "x....."],
    ["house_bill", "reported", "xGoooo", "xx...."],
    ["house_bill", "pass_over_house", "xxGooo", "xxx..."],
    ["senate_bill", "pass_over_senate", "xxGooo", "xxx..."],
    ["house_bill", "pass_back_senate", "xxxGoo", "xxxx.."],
    ["house_bill", "passed_bill", "xxxxGo", "xxxx.."],
    ["house_concurrent_resolution", "pass_over_house", "xGo", "xx."],
    // Both chambers voted, but never for the same version.
    ["house_concurrent_resolution", "pass_back_senate", "xxG", "xx."],
    ["senate_resolution", "introduced", "Go", "x."],
  ])("%s, %s: %s, and %s once its Congress ends", (type, status, on, off) => {
    expect(dots(type, status, null)).toBe(on);
    expect(dots(type, status, ENDED)).toBe(off);
  });

  it.each([
    ["house_bill", "enacted_signed", "xxxxxx"],
    ["senate_bill", "enacted_tendayrule", "xxxxxx"],
    ["house_bill", "enacted_veto_override", "xxxxxx"],
    ["house_resolution", "passed_simpleres", "xx"],
    ["senate_concurrent_resolution", "passed_concurrentres", "xxx"],
  ])("clears every stop of a finished %s, %s", (type, status, all) => {
    expect(dots(type, status, null)).toBe(all);
  });

  it.each([
    ["house_bill", "fail_originating_house", "xx...."],
    ["house_bill", "prov_kill_cloturefailed", "xxx..."],
    ["house_bill", "prov_kill_veto", "xxxx.."],
    ["house_resolution", "fail_originating_house", "x."],
    // H.R. 6504: the Senate passed it with changes the House rejected.
    ["house_bill", "prov_kill_pingpongfail", "xxxx.."],
    ["house_concurrent_resolution", "prov_kill_pingpongfail", "xx."],
  ])("has no gold stop on a %s that ended as %s", (type, status, route) => {
    expect(dots(type, status, null)).toBe(route);
    expect(dots(type, status, ENDED)).toBe(route);
  });

  it.each([
    ["house", "introduced", "Goooo", "x...."],
    ["senate", "introduced", "Goooo", "x...."],
    ["house", "reported", "xGooo", "xx..."],
    ["house", "pass_over_house", "xxGoo", "xxx.."],
    ["senate", "pass_over_senate", "xxGoo", "xxx.."],
    ["house", "pass_back_senate", "xxxGo", "xxxx."],
    ["house", "prov_kill_suspensionfailed", "xx...", "xx..."],
    ["senate", "fail_originating_senate", "xx...", "xx..."],
    ["house", "fail_second_senate", "xxx..", "xxx.."],
  ])(
    "gives a constitutional amendment five: %s, %s: %s, and %s once its Congress ends",
    (chamber, status, on, off) => {
      const dotsAt = (endedOn: Date | null) =>
        draw(
          `${chamber}_joint_resolution`,
          { status, steps, endedOn },
          "Proposing an amendment to the Constitution of the United States.",
        );
      expect(dotsAt(null)).toBe(on);
      expect(dotsAt(ENDED)).toBe(off);
    },
  );

  it("counts a committee's report, which the stored status leaves out", () => {
    // S. 5718, stored as introduced.
    const reported = rows([
      [
        "2026-11-20",
        "Committee",
        "Committee on Commerce, Science, and Transportation. Reported by Senator Cruz with an amendment in the nature of a substitute. Without written report.",
        "Senate",
      ],
      [
        "2026-11-12",
        "IntroReferral",
        "Read twice and referred to the Committee on Commerce, Science, and Transportation.",
        "Senate",
      ],
      ["2026-11-12", "IntroReferral", "Introduced in Senate"],
    ]);
    const on = (day: string) =>
      draw(
        "senate_bill",
        stage("senate_bill", "introduced", reported, { now: new Date(day) }),
      );
    expect(on("2026-12-29T18:00:00Z")).toBe("xGoooo");
    expect(on("2027-01-04T18:00:00Z")).toBe("xx....");
  });

  it("has none for an older bill whose log we don't have", () => {
    // H.R. 767 of the 110th: stored as introduced, though the House passed it.
    const older = stage("house_bill", "introduced", [], { congress: 110 });
    expect(draw("house_bill", older)).toBe("");
    const law = stage("house_bill", "enacted_signed", [], { congress: 110 });
    expect(draw("house_bill", law)).toBe("xxxxxx");
  });
});
