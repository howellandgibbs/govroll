import { describe, expect, it } from "vitest";
import { senatePage } from "../../../tests/fixtures/floor-pages";
import { readSenatePage } from "./senate-pail";

// The meetings are in the page's own words, except where a test needs a page
// that doesn't say enough.

const est = (time: string) => new Date(`${time}:00-05:00`);
const edt = (time: string) => new Date(`${time}:00-04:00`);

/** The previous meeting as read, whatever is up next. */
function previous(day: string, line: string) {
  const html = senatePage(
    ["Monday, Jan 25, 2027", "Convene at 3:00 p.m."],
    [day, line],
  );
  return readSenatePage(html, est("2026-12-28T13:06"))?.latest;
}

describe("readSenatePage", () => {
  it("reads the last pro forma session and the next", () => {
    const html = senatePage(
      [
        "Thursday, Dec 31, 2026",
        "Convene for a pro forma session at 12:00 p.m.",
      ],
      [
        "Monday, Dec 28, 2026",
        "The Senate convened at 1:00 p.m.  for a pro forma session.",
      ],
    );

    expect(readSenatePage(html, est("2026-12-28T13:06"))).toEqual({
      source: "senate_pail",
      latest: {
        convenedAt: est("2026-12-28T13:00"),
        adjournedAt: est("2026-12-28T13:00"),
        proForma: true,
        sineDie: false,
      },
      next: { at: est("2026-12-31T12:00"), proForma: true },
    });
  });

  it("takes the Senate to be sitting until the page moves on, past midnight too", () => {
    // Dec 19, 2026: convened at 9:00 a.m., adjourned at 4:24 the next morning.
    const html = senatePage(
      ["Saturday, Dec 19, 2026", "Convene at 9:00 a.m."],
      [
        "Friday, Dec 18, 2026",
        "The Senate convened at 10:00 a.m. and adjourned at 11:15 p.m.",
      ],
    );
    const at = (time: string) => readSenatePage(html, est(time));

    expect(at("2026-12-19T08:30")?.next).toEqual({
      at: est("2026-12-19T09:00"),
      proForma: false,
    });
    expect(at("2026-12-20T04:12")).toEqual({
      source: "senate_pail",
      latest: {
        convenedAt: est("2026-12-19T09:00"),
        adjournedAt: null,
        proForma: false,
        sineDie: false,
      },
      next: null,
    });
    // Two days on, the page has been left behind.
    expect(at("2026-12-21T09:30")).toBeNull();
  });

  it("reads days with one digit, padded or not", () => {
    const next = (day: string, line: string) =>
      readSenatePage(
        senatePage(
          [day, line],
          ["Friday, Dec 20, 2024", "The Senate convened at 10:00 a.m."],
        ),
        est("2024-12-21T00:00"),
      )?.next?.at;

    expect(next("Tuesday, Jan 06, 2026", "Convene at 10:00 a.m.")).toEqual(
      est("2026-01-06T10:00"),
    );
    expect(
      next(
        "Monday, Feb 3, 2025",
        "3:00 p.m.: Convene and begin a period of morning business.",
      ),
    ).toEqual(est("2025-02-03T15:00"));
  });

  it("reads when a meeting ended, on the day it began or later", () => {
    expect(
      previous(
        "Friday, Jan 03, 2025",
        "The Senate convened at 12:00 p.m. and adjourned at 1:25 p.m. No <a>record votes</a> were taken.",
      ),
    ).toEqual({
      convenedAt: est("2025-01-03T12:00"),
      adjournedAt: est("2025-01-03T13:25"),
      proForma: false,
      sineDie: false,
    });
    expect(
      previous(
        "Saturday, Jun 28, 2025",
        "The Senate convened at 2:00 p.m. and adjourned on Jun 30 at 1:14 a.m.",
      )?.adjournedAt,
    ).toEqual(edt("2025-06-30T01:14"));
    expect(
      previous(
        "Wednesday, Feb 05, 2025",
        "The Senate convened at 10:30 a.m. on Wednesday, February 5, 2025, and adjourned at 9:56 p.m. on Thursday, February 6, 2025.",
      )?.adjournedAt,
    ).toEqual(est("2025-02-06T21:56"));
  });

  it("knows a meeting too short for a roll call, whatever the page calls it", () => {
    expect(
      previous(
        "Thursday, Feb 19, 2026",
        "The Senate convened at 2:00 p.m. and adjourned at 2:00 p.m.",
      )?.proForma,
    ).toBe(true);
  });

  it("leaves out a last meeting it can't date the end of", () => {
    expect(
      previous("Monday, Dec 14, 2026", "The Senate convened at 3:00 p.m."),
    ).toBeNull();
  });

  it("answers nothing for a page in another shape", () => {
    const now = est("2026-12-28T13:06");
    expect(readSenatePage("<html>Access Denied</html>", now)).toBeNull();
    expect(
      readSenatePage(
        senatePage(["Schedule to be announced", ""], ["", ""]),
        now,
      ),
    ).toBeNull();
  });
});
