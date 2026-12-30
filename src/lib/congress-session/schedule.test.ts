import { describe, expect, it } from "vitest";
import {
  isSessionDay,
  nextRecess,
  nextSessionDay,
  type ScheduleWindow,
} from "./schedule";

const WINDOWS: ScheduleWindow[] = [
  { startDate: "2026-12-18", endDate: "2027-01-02", label: "Year-End Recess" },
  { startDate: "2027-01-08", endDate: "2027-01-08", label: "No votes" },
  { startDate: "2027-01-15", endDate: "2027-01-24", label: "District work" },
];

describe("isSessionDay", () => {
  it("is a weekday the calendar doesn't list as off", () => {
    expect(isSessionDay("2027-01-04", WINDOWS)).toBe(true);
    expect(isSessionDay("2027-01-08", WINDOWS)).toBe(false);
    expect(isSessionDay("2027-01-09", WINDOWS)).toBe(false); // Saturday
    expect(isSessionDay("2027-01-15", WINDOWS)).toBe(false); // first day off
    expect(isSessionDay("2027-01-24", WINDOWS)).toBe(false); // last day off
  });

  it("is the Sunday the new Congress opens", () => {
    expect(isSessionDay("2027-01-03", WINDOWS)).toBe(true);
    expect(isSessionDay("2027-01-10", WINDOWS)).toBe(false);
  });

  it("is unknown on either side of the calendar", () => {
    expect(isSessionDay("2026-12-17", WINDOWS)).toBeNull();
    expect(isSessionDay("2027-01-25", WINDOWS)).toBeNull();
    expect(isSessionDay("2027-01-04", [])).toBeNull();
  });
});

describe("nextSessionDay", () => {
  it("skips weekends and days off", () => {
    expect(nextSessionDay("2026-12-28", WINDOWS)).toBe("2027-01-03");
    expect(nextSessionDay("2027-01-07", WINDOWS)).toBe("2027-01-11");
  });

  it("is unknown where the calendar ends", () => {
    expect(nextSessionDay("2027-01-14", WINDOWS)).toBeNull();
  });
});

describe("nextRecess", () => {
  it("passes over a single day off", () => {
    expect(nextRecess("2027-01-04", WINDOWS)?.startDate).toBe("2027-01-15");
    expect(nextRecess("2027-01-15", WINDOWS)).toBeNull();
  });
});
