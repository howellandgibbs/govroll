import { describe, expect, it } from "vitest";
import {
  houseLog,
  realHouseLog,
  senatePage,
} from "../../../tests/fixtures/floor-pages";
import { labelFor } from "@/components/congress-status/resolve";
import { readHouseLog } from "./clerk-xml";
import { resolveChamberStatus } from "./compute";
import { RECESSES } from "./seed-calendar";
import { readSenatePage } from "./senate-pail";
import type { Chamber, FloorReport } from "./types";

const est = (time: string) => new Date(`${time}:00-05:00`);
const edt = (time: string) => new Date(`${time}:00-04:00`);

const windowsOf = (chamber: Chamber) =>
  RECESSES.filter((r) => r.chamber === chamber);

/** What a visitor reads about a chamber: the status, the fact under it and
 *  what comes next. */
function line(
  chamber: Chamber,
  floor: FloorReport | null,
  now: Date,
  lastVoteAt: Date | null = null,
) {
  const s = resolveChamberStatus(
    chamber,
    { floor, lastVoteAt, windows: windowsOf(chamber) },
    now,
  );
  return [labelFor(s.status), s.detail, s.nextTransitionLabel];
}

const house = async (now: Date, log: string, lastVoteAt?: Date) =>
  line("house", await readHouseLog(log, now), now, lastVoteAt);
const senate = (now: Date, page: string) =>
  line("senate", readSenatePage(page, now), now);
/** Neither the floor page nor a recent vote to go on. */
const calendarOnly = (chamber: Chamber, now: Date) => line(chamber, null, now);

const CONVENED = "The House convened, starting a new legislative day.";
const ADJOURNED = "The Speaker announced that the House do now adjourn.";
const PRO_FORMA = "The Senate convened at 1:00 p.m.  for a pro forma session.";

// The Senate's page from 1:05 p.m. on Dec 28, 2026, and what it should turn
// into after the next two meetings it announced.
const SENATE_DEC_28 = senatePage(
  ["Thursday, Dec 31, 2026", "Convene for a pro forma session at 12:00 p.m."],
  ["Monday, Dec 28, 2026", PRO_FORMA],
);
const SENATE_DEC_31 = senatePage(
  ["Sunday, Jan 03, 2027", "Convene for a pro forma session at 11:45 a.m."],
  [
    "Thursday, Dec 31, 2026",
    "The Senate convened at 12:00 p.m.  for a pro forma session.",
  ],
);
const HOUSE_DEC_31 = houseLog(
  "20270103T11:00",
  ["20261231T15:00:00", CONVENED],
  ["20261231T15:03:12", ADJOURNED],
);

describe("the last days of the 119th Congress", () => {
  const TO_COME = "New Congress convenes Sun, Jan 3";

  it("Dec 28: a meeting of a few minutes isn't a return", async () => {
    // What the House's log from Dec 24 said.
    const before = houseLog(
      "20261228T10:30",
      ["20261224T11:00:00", CONVENED],
      ["20261224T11:09:53", ADJOURNED],
    );
    expect(await house(est("2026-12-28T09:00"), before)).toEqual([
      "Recess",
      "The House meets at 10:30 a.m. ET today; its calendar lists no votes",
      TO_COME,
    ]);
    expect(
      await house(est("2026-12-28T11:30"), realHouseLog("20261228")),
    ).toEqual([
      "Recess",
      "The House met briefly at 10:30 a.m. ET today, with no roll call votes",
      TO_COME,
    ]);
    expect(senate(est("2026-12-28T13:30"), SENATE_DEC_28)).toEqual([
      "Recess",
      "The Senate met briefly at 1:00 p.m. ET today, with no roll call votes",
      TO_COME,
    ]);
  });

  it("Dec 29, Jan 1 and Jan 2: the next date is the opening, not the first weekday", async () => {
    for (const day of ["2026-12-29", "2027-01-01", "2027-01-02"]) {
      const now = est(`${day}T12:00`);
      const log = day < "2027" ? realHouseLog("20261228") : HOUSE_DEC_31;
      const page = day < "2027" ? SENATE_DEC_28 : SENATE_DEC_31;
      const expected = ["Recess", "Year-End Recess", TO_COME];
      expect(await house(now, log)).toEqual(expected);
      expect(senate(now, page)).toEqual(expected);
      expect(calendarOnly("house", now)).toEqual(expected);
      expect(calendarOnly("senate", now)).toEqual(expected);
    }
  });

  it("Dec 31: before, during and after each chamber's meeting", async () => {
    const at = (time: string) => est(`2026-12-31T${time}`);

    expect(senate(at("11:00"), SENATE_DEC_28)).toEqual([
      "Recess",
      "The Senate meets briefly at 12:00 p.m. ET today, with no votes planned",
      TO_COME,
    ]);
    expect(senate(at("12:00"), SENATE_DEC_28)[0]).toBe("Pro Forma");
    // The page still says "Convene": it can take hours to move on.
    expect(senate(at("12:30"), SENATE_DEC_28)).toEqual([
      "Recess",
      "The Senate met briefly at 12:00 p.m. ET today, with no roll call votes",
      TO_COME,
    ]);
    expect(await house(at("12:30"), realHouseLog("20261228"))).toEqual([
      "Recess",
      "The House meets at 3:00 p.m. ET today; its calendar lists no votes",
      TO_COME,
    ]);
    expect((await house(at("15:00"), realHouseLog("20261228")))[0]).toBe(
      "Pro Forma",
    );
    expect(await house(at("15:30"), HOUSE_DEC_31)).toEqual([
      "Recess",
      "The House met briefly at 3:00 p.m. ET today, with no roll call votes",
      TO_COME,
    ]);
  });
});

describe("Sunday, Jan 3, 2027, when the 120th Congress opens", () => {
  const at = (time: string) => est(`2027-01-03T${time}`);
  // The old House's last minutes, in the words of Jan 3, 2025.
  const oldHouse = houseLog(
    null,
    ["20270103T11:00:00", CONVENED],
    [
      "20270103T11:57:08",
      "The Speaker announced that the House do now adjourn Sine Die.",
    ],
  );

  it("says at what time it opens, even while the old one closes", async () => {
    const expected = [
      "Opening soon",
      "The new Congress opens today",
      "Convenes at 12:00 p.m. ET",
    ];
    expect(await house(at("09:00"), HOUSE_DEC_31)).toEqual(expected);
    expect(await house(at("11:58"), oldHouse)).toEqual(expected);
    expect(senate(at("11:50"), SENATE_DEC_31)).toEqual(expected);
    expect(calendarOnly("senate", at("09:00"))).toEqual(expected);
  });

  it("says both chambers are in session from noon, before their pages do", async () => {
    expect(await house(at("12:30"), oldHouse)).toEqual([
      "In Session",
      "Convened at 12:00 p.m. ET",
      "Next recess Jan 15 — Martin Luther King Jr. Day District Work Period",
    ]);
    expect(senate(at("12:30"), SENATE_DEC_31)).toEqual([
      "In Session",
      "Convened at 12:00 p.m. ET",
      "Next recess Jan 18 — State Work Period",
    ]);
    expect(calendarOnly("house", at("12:30"))[0]).toBe("In Session");
    // With no page to say when it adjourned, not for the whole day.
    expect(calendarOnly("house", at("18:00"))[0]).toBe("Status unavailable");
  });

  it("follows the pages once they show the new Congress", async () => {
    // Both as they went on Jan 3, 2025.
    const newHouse = houseLog(
      "20270104T12:00",
      ["20270103T12:00:00", CONVENED],
      ["20270103T18:26:05", ADJOURNED],
    );
    const newSenate = senatePage(
      ["Tuesday, Jan 05, 2027", "Convene at 12:00 p.m."],
      [
        "Sunday, Jan 03, 2027",
        "The Senate convened at 12:00 p.m. and adjourned at 1:25 p.m.",
      ],
    );

    expect(await house(at("19:00"), newHouse)).toEqual([
      "Adjourned",
      "Adjourned at 6:26 p.m. ET",
      "Returns Mon, Jan 4",
    ]);
    expect(senate(at("14:00"), newSenate)).toEqual([
      "Adjourned",
      "Adjourned at 1:25 p.m. ET",
      "Returns Tue, Jan 5",
    ]);
    // The Senate's page, not the first weekday, has the next meeting.
    expect(senate(est("2027-01-04T12:00"), newSenate)).toEqual([
      "No session",
      "No meeting scheduled today",
      "Next session Tue, Jan 5",
    ]);
  });
});

describe("January 2027 by the published calendars", () => {
  it("never sends anyone back on a weekend, a holiday or a day without votes", () => {
    const next = (chamber: Chamber, day: string) =>
      calendarOnly(chamber, est(`${day}T12:00`)).slice(1);

    // The House has no votes on Friday the 8th.
    expect(next("house", "2027-01-08")).toEqual([
      "No votes scheduled",
      "Next session Mon, Jan 11",
    ]);
    const weekend = "Weekend — chamber not in session";
    expect(next("house", "2027-01-09")).toEqual([
      weekend,
      "Returns Mon, Jan 11",
    ]);
    expect(next("senate", "2027-01-09")).toEqual([
      weekend,
      "Returns Mon, Jan 11",
    ]);
    // Monday the 18th is Martin Luther King Jr. Day, and both chambers are out
    // for that week.
    for (const day of ["2027-01-16", "2027-01-18", "2027-01-19"]) {
      expect(next("house", day)[1]).toBe("Returns Mon, Jan 25");
      expect(next("senate", day)[1]).toBe("Returns Mon, Jan 25");
    }
  });

  it("skips the pro forma sessions held during a recess", async () => {
    // As both chambers do every three days or so when they're away.
    const now = est("2027-01-18T12:00");
    const log = houseLog(
      "20270119T10:00",
      ["20270114T10:00:00", CONVENED],
      ["20270114T15:02:00", ADJOURNED],
    );
    const page = senatePage(
      ["Tuesday, Jan 19, 2027", "Convene for a pro forma session at 9:00 a.m."],
      [
        "Friday, Jan 15, 2027",
        "The Senate convened at 10:00 a.m. and adjourned at 11:31 a.m.",
      ],
    );
    expect((await house(now, log))[2]).toBe("Returns Mon, Jan 25");
    expect(senate(now, page)[2]).toBe("Returns Mon, Jan 25");
  });

  it("gives no return date past the end of the calendar", () => {
    expect(calendarOnly("house", est("2027-12-28T12:00"))).toEqual([
      "Recess",
      "Year-End Recess",
      null,
    ]);
  });

  it("claims nothing on a session day when no source answers", () => {
    expect(calendarOnly("house", est("2027-01-25T12:00"))).toEqual([
      "Status unavailable",
      null,
      null,
    ]);
  });
});

describe("a working day", () => {
  it("gives the time of a vote, for an hour, unless the House has adjourned since", async () => {
    // Dec 21, 2026: the last vote was at 4:41 p.m., the gavel fell at 5:02.
    const lastVote = est("2026-12-21T16:41");
    const sitting = realHouseLog("20261221", "20261221T16:45");

    expect((await house(est("2026-12-21T17:00"), sitting, lastVote))[0]).toBe(
      "Voting today",
    );
    expect((await house(est("2026-12-21T17:00"), sitting, lastVote))[1]).toBe(
      "Roll call vote at 4:41 p.m. ET",
    );
    expect(
      (await house(est("2026-12-21T17:45"), sitting, lastVote)).slice(0, 2),
    ).toEqual(["In Session", "Convened at 9:00 a.m. ET"]);
    expect(
      (
        await house(est("2026-12-21T17:30"), realHouseLog("20261221"), lastVote)
      ).slice(0, 2),
    ).toEqual(["Adjourned", "Adjourned at 5:02 p.m. ET"]);
  });

  it("names the day a sitting began when it runs past midnight", () => {
    // Dec 19, 2026: 9:00 a.m. to 4:24 the next morning.
    const page = senatePage(
      ["Saturday, Dec 19, 2026", "Convene at 9:00 a.m."],
      [
        "Friday, Dec 18, 2026",
        "The Senate convened at 10:00 a.m. and adjourned at 11:15 p.m.",
      ],
    );
    expect(senate(est("2026-12-20T04:12"), page).slice(0, 2)).toEqual([
      "In Session",
      "Convened Sat, Dec 19, at 9:00 a.m. ET",
    ]);
  });

  it("says the session of Congress is over when the chamber does", async () => {
    // Jan 3, 2025, with the clock stopped before noon.
    const now = est("2025-01-03T11:58");
    const log = realHouseLog("20250103", "20250103T11:58");
    expect((await house(now, log)).slice(0, 2)).toEqual([
      "Adjourned",
      "The House has held its last meeting of this session of Congress",
    ]);
  });

  it("doesn't call it a return when the page and the calendar disagree", () => {
    // On Dec 20, 2026 the page had the Senate convening the next morning, on
    // the first day of its recess. It met for one minute.
    const page = senatePage(
      ["Monday, Dec 21, 2026", "Convene at 10:00 a.m."],
      [
        "Saturday, Dec 19, 2026",
        "The Senate convened at 9:00 a.m. and adjourned on Dec 20 at 4:24 a.m.",
      ],
    );
    expect(senate(est("2026-12-20T12:00"), page)[2]).toBe(
      "Next session Mon, Dec 21",
    );
  });
});

describe("a quiet day is not a recess", () => {
  it("a scheduled weekday without a meeting is no_session, with the next session", () => {
    // Friday, Jun 12, 2026.
    const page = senatePage(
      ["Monday, Jun 15, 2026", "Convene at 3:00 p.m."],
      [
        "Thursday, Jun 11, 2026",
        "The Senate convened at 10:00 a.m. and adjourned at 4:43 p.m.",
      ],
    );
    expect(senate(edt("2026-06-12T12:00"), page)).toEqual([
      "No session",
      "No meeting scheduled today",
      "Next session Mon, Jun 15",
    ]);
    // The day after is a weekend, and says so.
    expect(senate(edt("2026-06-13T12:00"), page)).toEqual([
      "Recess",
      "Weekend — chamber not in session",
      "Returns Mon, Jun 15",
    ]);
  });

  it("a day inside a published recess goes by the recess's name", () => {
    expect(calendarOnly("house", edt("2026-06-12T12:00"))).toEqual([
      "Recess",
      "Juneteenth District Work Period",
      "Returns Tue, Jun 23",
    ]);
  });

  it("a single holiday goes by its name, but isn't a recess", () => {
    expect(calendarOnly("senate", edt("2026-06-19T12:00"))).toEqual([
      "No session",
      "Juneteenth",
      "Next session Mon, Jun 22",
    ]);
  });
});
