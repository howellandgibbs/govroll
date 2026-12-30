import { describe, expect, it } from "vitest";
import { addDays, isSessionDay } from "./schedule";
import { RECESSES } from "./seed-calendar";
import { CHAMBERS, type Chamber } from "./types";

const windowsOf = (chamber: Chamber) =>
  RECESSES.filter((r) => r.chamber === chamber);

/** "0103-07 0111-14": the days from the 3rd to the 7th, and so on. A range
 *  into the next month gives both ("1130-1203"). */
function days(ranges: string): string[] {
  return ranges.split(" ").flatMap((range) => {
    const [from, to] = range.split("-");
    const last = to.length === 4 ? to : from.slice(0, 2) + to;
    const iso = (md: string) => `2027-${md.slice(0, 2)}-${md.slice(2)}`;
    const all = [];
    for (let d = iso(from); d <= iso(last); d = addDays(d, 1)) all.push(d);
    return all;
  });
}

function sessionDaysOf2027(chamber: Chamber): string[] {
  const all = [];
  for (let d = "2027-01-01"; d <= "2027-12-31"; d = addDays(d, 1)) {
    if (isSessionDay(d, windowsOf(chamber))) all.push(d);
  }
  return all;
}

describe("the 2027 calendars", () => {
  it("leave the House exactly the days its own calendar marks for votes", () => {
    // The 132 days shaded "Votes" on the majority leader's 2027 calendar,
    // starting with the opening of the new Congress on a Sunday.
    const published = days(
      "0103-07 0111-14 0125-28 " +
        "0202-05 0208-11 0222-25 " +
        "0301-04 0309-12 0316-19 " +
        "0406-09 0412-15 0426-29 " +
        "0503-06 0517-20 0524-27 " +
        "0608-11 0614-17 0622-25 " +
        "0713-16 0719-22 0726-29 " +
        "0907-10 0913-16 0921-24 0927-30 " +
        "1012-14 1019-22 1025-28 " +
        "1108-10 1115-19 1130-1203 " +
        "1206-09 1213-16",
    );
    expect(published).toHaveLength(132);
    expect(sessionDaysOf2027("house")).toEqual(published);
  });

  it("have the Senate convening Jan 3 and away for the weeks its schedule names", () => {
    const senate = sessionDaysOf2027("senate");
    expect(senate[0]).toBe("2027-01-03");
    // The first weekday back after each State Work Period.
    for (const back of ["0125", "0222", "0405", "0426", "0517", "0607"]) {
      const day = `2027-${back.slice(0, 2)}-${back.slice(2)}`;
      expect(senate).toContain(day);
      expect(senate).not.toContain(addDays(day, -3));
    }
  });

  it("send neither chamber to work on a federal holiday", () => {
    // OPM's list, with the days a weekend holiday is observed.
    const holidays = days(
      "0101-01 0118-18 0215-15 0531-31 0618-18 0705-05 0906-06 1011-11 1111-11 1125-25 1224-24",
    );
    for (const chamber of CHAMBERS) {
      const due = sessionDaysOf2027(chamber);
      expect(holidays.filter((h) => due.includes(h))).toEqual([]);
    }
  });

  it("run through the end of the year, one break after another", () => {
    for (const chamber of CHAMBERS) {
      const rows = windowsOf(chamber);
      expect(rows.at(-1)!.endDate).toBe("2027-12-31");
      rows.forEach((row, i) => {
        expect(row.startDate <= row.endDate).toBe(true);
        if (i > 0) expect(row.startDate > rows[i - 1].endDate).toBe(true);
      });
    }
  });
});
