import { describe, it, expect } from "vitest";
import {
  formatJourneyDate,
  getJourneySteps,
  getStatusExplanation,
  lastDayToSign,
} from "./bill-helpers";

describe("formatJourneyDate", () => {
  // The bug: action dates are stored as UTC midnight (2026-04-13T00:00:00Z),
  // and dayjs(iso).format("MMM D") reads in the viewer's local timezone.
  // For any viewer west of UTC that renders as "Apr 12" — off by one day.
  // The formatter must render in UTC so calendar dates match congress.gov.
  it("formats a UTC-midnight ISO string in UTC regardless of the process timezone", () => {
    const iso = "2026-04-13T00:00:00.000Z";
    expect(formatJourneyDate(iso, "short")).toBe("Apr 13");
    expect(formatJourneyDate(iso, "long")).toBe("Apr 13, 2026");
  });

  it("handles New Year's UTC midnight without shifting the year backward", () => {
    const iso = "2026-01-01T00:00:00.000Z";
    expect(formatJourneyDate(iso, "long")).toBe("Jan 1, 2026");
  });
});

describe("lastDayToSign", () => {
  it.each([
    // Both became law unsigned the day after their last day.
    ["H.R. 6644, a law on Jul 11", "2026-06-29", "2026-07-10"],
    ["S. 629, a law on Jul 12", "2026-06-30", "2026-07-11"],
    // Vetoed on its last day.
    ["H.R. 185", "2026-12-04", "2026-12-16"],
    // Christmas and New Year's Day count.
    ["the bills of Dec 22", "2026-12-22", "2027-01-02"],
    ["a bill that arrives on a Sunday", "2026-12-20", "2026-12-31"],
  ])("counts ten days without Sundays: %s", (_, presented, last) => {
    expect(lastDayToSign(presented)).toBe(last);
  });
});

describe("getStatusExplanation", () => {
  const detail = (...args: Parameters<typeof getStatusExplanation>) =>
    getStatusExplanation(...args).detail;

  it("doesn't say the President has a bill that hasn't been sent", () => {
    const after = (facts?: Parameters<typeof getStatusExplanation>[2]) =>
      detail("house_bill", "passed_bill", facts).replace(
        "This bill has passed both the House and the Senate. ",
        "",
      );
    // Without its action log there's no telling.
    expect(after()).toBe(
      "From there it goes to the President, to be signed into law or vetoed.",
    );
    expect(after({ presentedOn: null })).toMatch(/^It goes to the President/);
    expect(after({ presentedOn: "2026-12-18" })).toBe(
      "It reached the President on Dec 18, 2026. The President has until Dec 30, 2026, to sign or veto it. With neither, it becomes law unless Congress has adjourned.",
    );
  });

  it("doesn't claim that an old bill never passed", () => {
    // H.R. 1628 of the 115th, the American Health Care Act, is stored as
    // introduced. The House passed it 217-213.
    for (const status of ["introduced", "reported"]) {
      const text = detail("house_bill", status, { ended: true });
      expect(text).toContain("That Congress has ended");
      expect(text).not.toMatch(/pass/);
    }
  });

  it("speaks of an ended Congress in the past", () => {
    for (const status of [
      "introduced",
      "reported",
      "pass_over_house",
      "pass_back_senate",
      "prov_kill_cloturefailed",
      "prov_kill_suspensionfailed",
      "prov_kill_pingpongfail",
      "prov_kill_veto",
    ]) {
      const text = detail("house_bill", status, { ended: true });
      expect(text, status).toMatch(/ended/);
      expect(text, status).not.toMatch(
        /awaiting|is now before|must now|could (?:be|still)|can still|can attempt|working its way/,
      );
    }
  });

  it("calls a resolution a resolution", () => {
    expect(detail("house_resolution", "introduced")).toMatch(
      /^This resolution has been filed/,
    );
    expect(detail("senate_joint_resolution", "pass_over_senate")).toMatch(
      /^This joint resolution has been approved/,
    );
  });
});

describe("getJourneySteps", () => {
  it("doesn't put a signature on a law the President never signed", () => {
    for (const status of ["enacted_tendayrule", "enacted_veto_override"]) {
      const steps = getJourneySteps("house_bill", status);
      expect(steps.map((s) => s.label)).not.toContain("Presidential signature");
      expect(steps.every((s) => s.status === "completed")).toBe(true);
    }
  });
});
