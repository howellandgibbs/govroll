import { expect, it } from "vitest";
import { easternTime, formatDay, formatEtTime } from "./format";

it("reads a Washington clock in winter and in summer", () => {
  expect(easternTime("2027-01-03", "12:00").toISOString()).toBe(
    "2027-01-03T17:00:00.000Z",
  );
  expect(easternTime("2027-07-13", "12:00").toISOString()).toBe(
    "2027-07-13T16:00:00.000Z",
  );
});

it("writes times and days the way the line shows them", () => {
  expect(formatEtTime(new Date("2026-12-31T20:00:00Z"))).toBe("3:00 p.m.");
  expect(formatEtTime(new Date("2026-12-28T15:30:00Z"))).toBe("10:30 a.m.");
  expect(formatDay("2027-01-03")).toBe("Sun, Jan 3");
});
