import { describe, expect, it } from "vitest";
import {
  findRollCallResult,
  readRollCallResult,
  readRollCallResults,
} from "./roll-call-result";

const row = (date: string, text: string) => ({
  actionDate: new Date(`${date}T00:00:00.000Z`),
  text,
});
const read = (text: string) => readRollCallResult(row("2025-01-01", text));

// Every row here is copied from the official log of a real bill.
describe("readRollCallResult", () => {
  it("reads a House vote, with the members who voted present", () => {
    expect(
      readRollCallResult(
        row(
          "2025-05-22",
          "On passage Passed by the Yeas and Nays: 215 - 214, 1 Present (Roll no. 145). (text: CR H2235-2334)",
        ),
      ),
    ).toEqual({
      chamber: "House",
      number: 145,
      date: "2025-05-22",
      yeas: 215,
      nays: 214,
      present: 1,
      carried: true,
      motion: null,
    });
  });

  it("reads a Senate vote, with the Vice President's in the count", () => {
    expect(
      readRollCallResult(
        row(
          "2025-07-01",
          "Passed Senate with an amendment by Yea-Nay Vote. 51 - 50. Record Vote Number: 372.",
        ),
      ),
    ).toEqual({
      chamber: "Senate",
      number: 372,
      date: "2025-07-01",
      yeas: 51,
      nays: 50,
      present: null,
      carried: true,
      motion: null,
    });
  });

  it.each([
    // [text, chamber, number, "yeas-nays", carried]
    [
      "On motion that the House agree to the Senate amendment Agreed to by recorded vote: 218 - 214 (Roll no. 190). (text: CR H3059-3143)",
      "House",
      190,
      "218-214",
      true,
    ],
    [
      "Failed of passage/not agreed to in House On motion to suspend the rules and pass the bill Failed by the Yeas and Nays: (2/3 required): 242 - 177, 1 Present (Roll no. 345).",
      "House",
      345,
      "242-177",
      false,
    ],
    [
      "On motion to suspend the rules and pass the bill, as amended Agreed to by the Yeas and Nays (2/3 required): 380 - 38 (Roll No. 226).",
      "House",
      226,
      "380-38",
      true,
    ],
    [
      "Two-thirds of the Members present having voted in the affirmative the bill is passed, the objections of the President to the contrary notwithstanding. Passed by the Yeas and Nays: (2/3 required): 415 - 5 (Roll no. 379).",
      "House",
      379,
      "415-5",
      true,
    ],
    [
      "Passed Senate over veto by Yea-Nay Vote. 98 - 1. Record Vote Number: 316.",
      "Senate",
      316,
      "98-1",
      true,
    ],
    // A tie with no Vice President to break it.
    [
      "Failed of passage in Senate by Yea-Nay Vote. 50 - 50. Record Vote Number: 654.",
      "Senate",
      654,
      "50-50",
      false,
    ],
    // A tie the Vice President broke, whose vote isn't in this count.
    [
      "Point of order that the measure is not entitled to expedited procedures under 50 U.S.C. 1546(a) raised against the measure agreed to in Senate by Yea-Nay Vote. 50 - 50. Record Vote Number: 9.",
      "Senate",
      9,
      "50-50",
      true,
    ],
    // More yeas than nays, and still short of what it needed.
    [
      "Upon reconsideration, under the order of 9/18/2025, not having achieved 60 votes in the affirmative, failed of passage in Senate by Yea-Nay Vote. 55 - 45. Record Vote Number: 535.",
      "Senate",
      535,
      "55-45",
      false,
    ],
    [
      "Cloture, not having achieved 60 votes in the affirmative, was not invoked in Senate by Yea-Nay Vote. 43 - 37. Record Vote Number: 633. (CR S8501)",
      "Senate",
      633,
      "43-37",
      false,
    ],
    [
      "Senate agreed, under the order of 12/20/2026, having achieved 60 votes in the affirmative, to the House amendment to S. 1353 by Yea-Nay Vote. 73 - 25. Record Vote Number: 339.",
      "Senate",
      339,
      "73-25",
      true,
    ],
    // The vote being reconsidered failed; this motion carried.
    [
      "Motion to table the motion to reconsider the vote by which S.J. Res. 49 failed of passage (Record Vote No. 225) agreed to in Senate by Yea-Nay Vote. 50 - 49. Record Vote Number: 226.",
      "Senate",
      226,
      "50-49",
      true,
    ],
    // Older Congresses.
    [
      "Disagreed to in Senate by Yea-Nay Vote. 12 - 84. Record Vote Number: 4.",
      "Senate",
      4,
      "12-84",
      false,
    ],
    [
      "Passed Senate with amendments by Yea-Nay Vote. 91-9. Record Vote No: 227.",
      "Senate",
      227,
      "91-9",
      true,
    ],
    [
      "Passed House Over Veto by Yea-Nay Vote: 309 - 81 (Record Vote No: 53).",
      "House",
      53,
      "309-81",
      true,
    ],
    [
      "Passed/agreed to in Senate: Measure passed Senate, amended, roll call #103 (60-13).",
      "Senate",
      103,
      "60-13",
      true,
    ],
    [
      "House agreed to conference report, roll call #820 (360-35).",
      "House",
      820,
      "360-35",
      true,
    ],
  ])("%s", (text, chamber, number, count, carried) => {
    const result = read(text);
    expect(result).toMatchObject({ chamber, number, carried });
    expect(`${result?.yeas}-${result?.nays}`).toBe(count);
  });

  it.each([
    [
      "On motion to table Agreed to by the Yeas and Nays: 344 - 79 (Roll no. 175).",
      "table",
    ],
    [
      "On motion to table the measure Agreed to by the Yeas and Nays: 237 - 140, 47 Present (Roll no. 322).",
      "table",
    ],
    [
      "On motion to table Failed by the Yeas and Nays: 209 - 211, 1 Present (Roll no. 60).",
      "table",
    ],
    [
      "On motion to refer Agreed to by the Yeas and Nays: 211 - 204 (Roll no. 317).",
      "refer",
    ],
    // What was set aside here is a motion, not the measure.
    [
      "Table Motion to Discharge Agreed to by the Yeas and Nays: 200 - 198 (Roll no. 265).",
      null,
    ],
    [
      "On motion to table the motion to reconsider Agreed to by the Yeas and Nays: 211 - 204 (Roll no. 317).",
      null,
    ],
  ])("says which motions put the measure aside: %s", (text, motion) => {
    expect(read(text)?.motion).toBe(motion);
  });

  it.each([
    "Passed/agreed to in House: On motion to suspend the rules and pass the bill Agreed to by voice vote. (text: CR H34-35)",
    "Passed Senate without amendment by Unanimous Consent.",
    // These give the number of the vote they'd reopen, and no count.
    "Motion by Senator Thune to reconsider the vote by which S.J. Res. 49 failed of passage (Record Vote No. 225) made in Senate.",
    "Motion by Senator Schumer to reconsider the vote by which S. 2882 failed of passage (Record Vote No. 527) agreed to in Senate by Voice Vote.",
    // A committee's vote has no roll call number.
    "Ordered to be Reported (Amended) by the Yeas and Nays: 17 - 2.",
  ])("isn't a counted vote of a chamber: %s", (text) => {
    expect(read(text)).toBeNull();
  });
});

describe("findRollCallResult", () => {
  const results = readRollCallResults([
    row("2025-01-22", "Referred to the Committee on the Judiciary."),
    row(
      "2025-06-12",
      "On passage Passed by the Yeas and Nays: 214 - 212 (Roll no. 168). (text: CR H2796)",
    ),
    row(
      "2026-06-10",
      "On passage Failed by the Yeas and Nays: 200 - 210 (Roll no. 168).",
    ),
    row(
      "2025-06-12",
      "Passed Senate without amendment by Yea-Nay Vote. 60 - 40. Record Vote Number: 168.",
    ),
  ]);

  it("matches on the chamber, the number and the day", () => {
    expect(
      findRollCallResult(results, {
        chamber: "house",
        rollCallNumber: 168,
        votedAt: new Date("2025-06-12T15:31:00.000Z"),
      }),
    ).toMatchObject({ yeas: 214, nays: 212, carried: true });
    // The numbers start again every January.
    expect(
      findRollCallResult(results, {
        chamber: "house",
        rollCallNumber: 168,
        votedAt: new Date("2026-06-10T15:31:00.000Z"),
      }),
    ).toMatchObject({ yeas: 200, nays: 210, carried: false });
    expect(
      findRollCallResult(results, {
        chamber: "senate",
        rollCallNumber: 168,
        votedAt: new Date("2025-06-12T00:00:00.000Z"),
      }),
    ).toMatchObject({ yeas: 60, nays: 40 });
  });

  it("finds a late vote that's stored a day after it was held", () => {
    // How the votes of 2024 are stored: in UTC, not Washington time.
    expect(
      findRollCallResult(results, {
        chamber: "house",
        rollCallNumber: 168,
        votedAt: new Date("2025-06-13T01:49:00.000Z"),
      }),
    ).toMatchObject({ yeas: 214, date: "2025-06-12" });
  });

  it("doesn't guess", () => {
    const votedAt = new Date("2025-06-12T15:31:00.000Z");
    const vote = { chamber: "house", rollCallNumber: 168, votedAt };
    expect(findRollCallResult(results, { ...vote, votedAt: null })).toBeNull();
    expect(
      findRollCallResult(results, { ...vote, rollCallNumber: 169 }),
    ).toBeNull();
    expect(
      findRollCallResult(results, { ...vote, rollCallNumber: null }),
    ).toBeNull();
    expect(
      findRollCallResult(results, {
        ...vote,
        votedAt: new Date("2025-06-20T15:31:00.000Z"),
      }),
    ).toBeNull();
    expect(findRollCallResult([], vote)).toBeNull();
  });
});
