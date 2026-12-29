/**
 * Pins the parsing of the chambers' roll-call XML and the GovTrack-compatible
 * category vocabulary. New rows must be indistinguishable from the
 * GovTrack-era rows already stored: alignment math (votes.ts) only counts
 * passage-category votes, and vote grouping keys on the category label.
 */
import { describe, expect, it } from "vitest";

import {
  congressForYear,
  houseLegisNumToBillId,
  parseHouseRollCall,
  parseSenateRollCall,
  parseSenateVoteMenu,
  senateVoteCategory,
  sessionYears,
  voteCategory,
} from "./official-votes";

describe("voteCategory", () => {
  it.each([
    ["On Passage", "passage"],
    ["On Motion to Suspend the Rules and Pass", "passage_suspension"],
    [
      "On Motion to Suspend the Rules and Pass, as Amended",
      "passage_suspension",
    ],
    ["On Agreeing to the Resolution", "passage"],
    ["On Agreeing to the Amendment", "amendment"],
    ["On Ordering the Previous Question", "procedural"],
    ["On Motion to Recommit", "recommit"],
    ["On Overriding the Veto", "veto_override"],
    ["Call of the House", "quorum"],
    ["On the Cloture Motion", "cloture"],
    ["On Cloture on the Motion to Proceed", "cloture"],
    ["On the Nomination", "nomination"],
    ["On the Motion to Table", "procedural"],
    ["On Passage of the Bill", "passage"],
    ["", "unknown"],
  ])("%j → %s", (question, category) => {
    expect(voteCategory(question)).toBe(category);
  });
});

describe("senateVoteCategory", () => {
  // Upstream categorizes a Senate vote on its full question text, normalized
  // first; these are the live files' vote_question_text forms.
  it.each([
    [
      "On the Motion (Motion to Concur in the House Amendment to S. 2403)",
      "passage",
    ],
    [
      "On the Motion (Motion to Recede from the Senate Amendment to H.R. 1 and Concur with Further Amendment)",
      "passage",
    ],
    [
      "On the Motion (Motion to Waive All Applicable Budgetary Discipline Re: Kennedy Amdt. No. 5414)",
      "procedural",
    ],
    ["On the Motion to Proceed S. 2", "procedural"],
    ["On the Motion to Table", "procedural"],
    ["On Cloture on the Motion to Proceed S. 2", "cloture"],
    ["On the Cloture Motion S. 5", "cloture"],
    ["On the Joint Resolution S.J.Res. 123", "passage"],
    ["On the Concurrent Resolution S.Con.Res. 33", "passage"],
    ["On Passage of the Bill S. 2", "passage"],
    [
      "On the Amendment S.Amdt. 14 to S.Amdt. 8 to S. 5 (No short title on file)",
      "amendment",
    ],
    ["On the Nomination PN1129", "nomination"],
  ])("%j → %s", (question, category) => {
    expect(senateVoteCategory(question)).toBe(category);
  });
});

describe("houseLegisNumToBillId", () => {
  it.each([
    ["H R 1234", "house_bill-1234-119"],
    ["H RES 1075", "house_resolution-1075-119"],
    ["H J RES 210", "house_joint_resolution-210-119"],
    ["H CON RES 93", "house_concurrent_resolution-93-119"],
    ["S 2403", "senate_bill-2403-119"],
    ["S J RES 5", "senate_joint_resolution-5-119"],
  ])("%j → %s", (legisNum, billId) => {
    expect(houseLegisNumToBillId(legisNum, 119)).toBe(billId);
  });

  it.each(["QUORUM", "MOTION", "ADJOURN", "JOURNAL", ""])(
    "%j is not a bill",
    (legisNum) => {
      expect(houseLegisNumToBillId(legisNum, 119)).toBeNull();
    },
  );
});

describe("congressForYear", () => {
  it("maps the year a session began in to congress + session", () => {
    expect(congressForYear(2025)).toEqual({ congress: 119, session: 1 });
    expect(congressForYear(2026)).toEqual({ congress: 119, session: 2 });
    expect(congressForYear(2027)).toEqual({ congress: 120, session: 1 });
  });
});

describe("sessionYears", () => {
  it.each([
    ["2026-12-31", [2026]],
    // The fiscal cliff vote is the Clerk's roll 659 of 2012.
    ["2013-01-01", [2012]],
    ["2027-01-02", [2026]],
    // One session ends at noon and the next begins.
    ["2027-01-03", [2026, 2027]],
    ["2027-01-04", [2027]],
  ])("a vote on %s belongs to %j", (day, years) => {
    expect(sessionYears(day)).toEqual(years);
  });
});

describe("parseHouseRollCall", () => {
  const roll = `<?xml version="1.0" encoding="utf-8"?>
<rollcall-vote><vote-metadata>
  <congress>119</congress><rollcall-num>314</rollcall-num>
  <legis-num>S 2403</legis-num>
  <vote-question>On Motion to Suspend the Rules and Pass</vote-question>
  <action-date>16-Sep-2026</action-date>
  <action-time time-etz="19:05">7:05 PM</action-time>
  <vote-desc></vote-desc>
</vote-metadata><vote-data>
  <recorded-vote><legislator name-id="A000370" unaccented-name="Adams" state="NC">Adams</legislator><vote>Yea</vote></recorded-vote>
  <recorded-vote><legislator name-id="A000055" unaccented-name="Aderholt" state="AL">Aderholt</legislator><vote>Not Voting</vote></recorded-vote>
</vote-data></rollcall-vote>`;

  it("parses a live-format roll call", async () => {
    const rc = await parseHouseRollCall(roll);
    expect(rc).toMatchObject({
      chamber: "house",
      congress: 119,
      rollCallNumber: 314,
      category: "passage_suspension",
      billId: "senate_bill-2403-119",
    });
    // ET wall clock in UTC fields — the GovTrack-era votedAt convention.
    expect(rc!.votedAt.toISOString()).toBe("2026-09-16T19:05:00.000Z");
    expect(rc!.voters).toEqual([
      {
        bioguideId: "A000370",
        lisId: null,
        lastName: "Adams",
        state: "NC",
        vote: "Yea",
      },
      {
        bioguideId: "A000055",
        lisId: null,
        lastName: "Aderholt",
        state: "AL",
        vote: "Not Voting",
      },
    ]);
  });

  it("returns null for the Clerk's not-yet-published placeholder", async () => {
    expect(
      await parseHouseRollCall(
        '<xml>Error sanitizing file "roll315.xml". Please try again.</xml>',
      ),
    ).toBeNull();
  });

  // Real votes on impeachment resolutions, whose descriptions all begin
  // "Impeaching": 2025 roll 322, 2026 roll 317, 2024 rolls 42 and 43.
  it.each([
    ["On Motion to Table", "procedural"],
    ["On Motion to Refer", "procedural"],
    ["On Motion to Reconsider", "procedural"],
    ["On Agreeing to the Resolution, as Amended", "passage"],
  ])(
    "categorizes an impeachment vote by its question: %j → %s",
    async (question, category) => {
      const rc = await parseHouseRollCall(
        roll
          .replace("S 2403", "H RES 863")
          .replace(
            "<vote-desc></vote-desc>",
            "<vote-desc>Impeaching Alejandro Nicholas Mayorkas, Secretary of Homeland Security, for high crimes and misdemeanors</vote-desc>",
          )
          .replace("On Motion to Suspend the Rules and Pass", question),
      );
      expect(rc!.category).toBe(category);
    },
  );
});

describe("parseSenateRollCall", () => {
  const vote = (
    doc: string,
    amendment = "",
  ) => `<?xml version="1.0"?><roll_call_vote>
  <congress>119</congress><session>2</session><vote_number>254</vote_number>
  <vote_date>September 30, 2026,  12:51 PM</vote_date>
  <question>On Cloture on the Motion to Proceed
  </question>
  <vote_title>Motion to Invoke Cloture</vote_title>
  <document>${doc}</document>
  <amendment>${amendment}</amendment>
  <members>
    <member><last_name>Alsobrooks</last_name><state>MD</state><vote_cast>Nay</vote_cast><lis_member_id>S428</lis_member_id></member>
    <member><last_name>Banks</last_name><state>IN</state><vote_cast>Present, Giving Live Pair</vote_cast><lis_member_id>S441</lis_member_id></member>
  </members></roll_call_vote>`;

  it("parses a bill vote with LIS-keyed members", async () => {
    const rc = await parseSenateRollCall(
      vote(
        "<document_congress>119</document_congress><document_type>H.R.</document_type><document_number>9340</document_number>",
      ),
    );
    expect(rc).toMatchObject({
      chamber: "senate",
      rollCallNumber: 254,
      category: "cloture",
      billId: "house_bill-9340-119",
    });
    expect(rc.votedAt.toISOString()).toBe("2026-09-30T12:51:00.000Z");
    expect(rc.voters.map((v) => [v.lisId, v.vote])).toEqual([
      ["S428", "Nay"],
      ["S441", "Present"],
    ]);
  });

  it("links an amendment vote to the bill it amends", async () => {
    const rc = await parseSenateRollCall(
      vote(
        "<document_type/><document_number/>",
        "<amendment_number>S.Amdt. 12</amendment_number><amendment_to_document_number>S. 4668</amendment_to_document_number>",
      ),
    );
    expect(rc.billId).toBe("senate_bill-4668-119");
  });

  it("categorizes on the full question text, not the short <question>", async () => {
    const rc = await parseSenateRollCall(
      vote(
        "<document_type>S.</document_type><document_number>2403</document_number>",
      ).replace(
        /<question>[\s\S]*?<\/question>/,
        "<question>On the Motion</question><vote_question_text>On the Motion (Motion to Concur in the House Amendment to S. 2403)</vote_question_text>",
      ),
    );
    expect(rc.category).toBe("passage");
  });

  it("leaves nominations unlinked", async () => {
    const rc = await parseSenateRollCall(
      vote(
        "<document_type>PN</document_type><document_number>1129</document_number>",
      ),
    );
    expect(rc.billId).toBeNull();
  });
});

describe("parseSenateVoteMenu", () => {
  const menu = (year: number, votes: [number: string, date: string][]) =>
    `<vote_summary><congress_year>${year}</congress_year><votes>${votes
      .map(
        ([number, date]) =>
          `<vote><vote_number>${number}</vote_number><vote_date>${date}</vote_date></vote>`,
      )
      .join("")}</votes></vote_summary>`;

  it("dates each vote using the menu's session year", async () => {
    expect(
      await parseSenateVoteMenu(
        menu(2026, [
          ["00256", "30-Sep"],
          ["00001", "05-Jan"],
        ]),
        2026,
      ),
    ).toEqual([
      { voteNumber: 256, date: "2026-09-30" },
      { voteNumber: 1, date: "2026-01-05" },
    ]);
  });

  it("dates a session's January votes at its end in the next year", async () => {
    // From the live menu of the 116th Congress's 2nd session. Vote 291 ended
    // debate on the veto of H.R. 6395, and 292 overrode it.
    expect(
      await parseSenateVoteMenu(
        menu(2020, [
          ["00292", "01-Jan"],
          ["00291", "01-Jan"],
          ["00290", "30-Dec"],
          ["00002", "07-Jan"],
          ["00001", "06-Jan"],
        ]),
        2020,
      ),
    ).toEqual([
      { voteNumber: 292, date: "2021-01-01" },
      { voteNumber: 291, date: "2021-01-01" },
      { voteNumber: 290, date: "2020-12-30" },
      { voteNumber: 2, date: "2020-01-07" },
      { voteNumber: 1, date: "2020-01-06" },
    ]);
  });

  it("dates votes on a session's opening day in its own year", async () => {
    const opening: [string, string][] = [
      ["00002", "03-Jan"],
      ["00001", "03-Jan"],
    ];
    const dates = async (votes: [string, string][]) =>
      (await parseSenateVoteMenu(menu(2027, votes), 2027)).map((v) => v.date);
    expect(await dates(opening)).toEqual(["2027-01-03", "2027-01-03"]);
    expect(await dates([["00003", "06-Jan"], ...opening])).toEqual([
      "2027-01-06",
      "2027-01-03",
      "2027-01-03",
    ]);
  });

  it("finds no votes in another session's menu", async () => {
    // On 2026-12-28 senate.gov answered vote_menu_120_1.xml with this one.
    expect(
      await parseSenateVoteMenu(menu(2026, [["00340", "20-Dec"]]), 2027),
    ).toEqual([]);
  });

  it("refuses a menu it doesn't recognize", async () => {
    await expect(
      parseSenateVoteMenu("<votes><vote/></votes>", 2026),
    ).rejects.toThrow(/Unrecognized Senate vote menu/);
  });
});
