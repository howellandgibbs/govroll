import { describe, expect, it } from "vitest";
import { voteCastAt } from "./vote-time";

const cast = (stored: string) => voteCastAt(new Date(stored)).toISOString();

describe("voteCastAt", () => {
  it("reads the stored fields as Eastern standard time in winter", () => {
    // 7:07 p.m. in Washington on Dec 1 is 00:07 UTC on Dec 2.
    expect(cast("2026-12-01T19:07:00Z")).toBe("2026-12-02T00:07:00.000Z");
  });

  it("reads them as daylight time in summer", () => {
    expect(cast("2026-07-01T19:07:00Z")).toBe("2026-07-01T23:07:00.000Z");
  });

  it("gets the offset right on the days the clocks change", () => {
    expect(cast("2026-03-08T01:30:00Z")).toBe("2026-03-08T06:30:00.000Z");
    expect(cast("2026-03-08T14:00:00Z")).toBe("2026-03-08T18:00:00.000Z");
    expect(cast("2026-11-01T14:00:00Z")).toBe("2026-11-01T19:00:00.000Z");
  });

  it("counts a vote stored as a day only from the end of that day", () => {
    expect(cast("2026-12-01T00:00:00Z")).toBe("2026-12-02T05:00:00.000Z");
  });
});
