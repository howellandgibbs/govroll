import { describe, it, expect } from "vitest";
import {
  formatJourneyDate,
  getJourneySteps,
  getStatusExplanation,
  isConstitutionalAmendment,
  lastDayToSign,
  type Measure,
  type StatusFacts,
} from "./bill-helpers";

/** A measure whose title doesn't set it apart. */
const ordinary = (billType: string): Measure => ({
  billType,
  title: "To amend title 5, United States Code.",
});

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
  const detail = (billType: string, status: string, facts?: StatusFacts) =>
    getStatusExplanation(ordinary(billType), status, facts).detail;

  it("doesn't say the President has a bill that hasn't been sent", () => {
    const after = (facts?: StatusFacts) =>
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
      const steps = getJourneySteps(ordinary("house_bill"), status);
      expect(steps.map((s) => s.label)).not.toContain("Presidential signature");
      expect(steps.every((s) => s.status === "completed")).toBe(true);
    }
  });
});

describe("isConstitutionalAmendment", () => {
  it.each([
    [
      "H.J.Res. 222 of the 119th",
      "house_joint_resolution",
      "Proposing an amendment to the Constitution of the United States to prohibit any person who has citizenship of a country other than the United States from serving as a Representative or Senator in Congress.",
    ],
    [
      "H.J.Res. 11 of the 119th, with its stray full stop",
      "house_joint_resolution",
      ".Proposing a balanced budget amendment to the Constitution requiring that each agency and department's funding is justified.",
    ],
    [
      "S.J.Res. 219 of the 119th",
      "senate_joint_resolution",
      "A joint resolution proposing an amendment to the Constitution of the United States requiring a balanced budget and establishing the requisite procedures.",
    ],
    [
      "S.J.Res. 16 of the 105th",
      "senate_joint_resolution",
      "A joint resolution proposing a constitutional amendment to limit congressional terms.",
    ],
    [
      "S.J.Res. 249 of the 102nd",
      "senate_joint_resolution",
      "A joint resolution to propose an amendment to the Constitution of the United States to protect the cultural rights of all Americans.",
    ],
    // Congress.gov lists these by their short titles.
    [
      "H.J.Res. 88 of the 109th",
      "house_joint_resolution",
      "Marriage Protection Amendment",
    ],
    [
      "H.J.Res. 4 of the 111th",
      "house_joint_resolution",
      "Health Protection Amendment of 2009",
    ],
    [
      "H.J.Res. 22 of the 112th",
      "house_joint_resolution",
      "Preserving Capitalism in America Amendment",
    ],
  ])("finds %s", (_, billType, title) => {
    expect(isConstitutionalAmendment({ billType, title })).toBe(true);
  });

  it.each([
    [
      "H.J.Res. 70 of the 119th, against an arms sale",
      "house_joint_resolution",
      "Providing for congressional disapproval of the proposed license amendment for the export to Israel of certain defense articles and services.",
    ],
    [
      "a disapproval of an agency's rule",
      "senate_joint_resolution",
      "A joint resolution providing for congressional disapproval under chapter 8 of title 5, United States Code, of the rule submitted by the Environmental Protection Agency.",
    ],
    // About amendments that Congress proposed long before.
    [
      "S.J.Res. 38 of the 119th",
      "senate_joint_resolution",
      "A joint resolution establishing the ratification of the Equal Rights Amendment.",
    ],
    [
      "S.J.Res. 4 of the 118th",
      "senate_joint_resolution",
      "A joint resolution removing the deadline for the ratification of the Equal Rights Amendment.",
    ],
    [
      "S.J.Res. 299 of the 102nd",
      "senate_joint_resolution",
      "A joint resolution to state the finding of Congress that the Amendment to the Constitution of the United States relating to compensation for Members of Congress has been duly ratified, and for other purposes.",
    ],
    // The words of an amendment, on a measure that isn't one.
    [
      "H.R. 37 of the 119th",
      "house_bill",
      "Proposing a Federal debt limit amendment to the Constitution of the United States.",
    ],
    [
      "H.Con.Res. 15 of the 119th",
      "house_concurrent_resolution",
      "Calling an Article V Convention for proposing a Fiscal Responsibility Amendment to the United States Constitution and stipulating ratification by a vote of We the People, and for other purposes.",
    ],
    [
      "H.Res. 730 of the 119th",
      "house_resolution",
      "Providing for consideration of the joint resolution (H.J.Res.4) proposing an amendment to the Constitution of the United States to provide that debate upon legislation pending before the Senate may not be brought to a close without the concurrence of a minimum of three-fifths of the Senators.",
    ],
    [
      "H.Res. 801 of the 119th",
      "house_resolution",
      "Providing for the consideration of the joint resolution (H. J. Res. 12) proposing an amendment to the Constitution of the United States to limit the number of terms that a Member of Congress may serve.",
    ],
  ])("leaves out %s", (_, billType, title) => {
    expect(isConstitutionalAmendment({ billType, title })).toBe(false);
  });
});

describe("a proposed constitutional amendment", () => {
  const amendment = (chamber: "house" | "senate"): Measure => ({
    billType: `${chamber}_joint_resolution`,
    title:
      "Proposing an amendment to the Constitution of the United States requiring a balanced budget for the Federal Government.",
  });
  const explain = (status: string, facts?: StatusFacts) =>
    getStatusExplanation(amendment("house"), status, facts);

  it("needs two-thirds of each chamber and 38 states, and no President", () => {
    expect(getStatusExplanation(amendment("senate"), "introduced")).toEqual({
      headline: "Introduced in the Senate",
      detail:
        "This proposed constitutional amendment has been filed and is working its way through Congress. It will need two-thirds of the vote in both the Senate and the House, then ratification by 38 of the 50 states, to become part of the Constitution. It doesn't go to the President.",
    });
  });

  it("goes to the states from Congress, even once that Congress has ended", () => {
    for (const status of ["passed_bill", "conference_passed_house"]) {
      for (const facts of [{}, { ended: true }, { presentedOn: null }]) {
        expect(explain(status, facts)).toEqual({
          headline: "Passed Congress",
          detail:
            "This proposed constitutional amendment has passed both the House and the Senate. It goes to the states, not the President, and becomes part of the Constitution if 38 of the 50 ratify it. We don't track how many have.",
        });
      }
    }
  });

  it("fell short of two-thirds when it lost, and any later vote would need as many", () => {
    // H.J.Res. 139 of the 119th got 211 votes to 207.
    const lost = "prov_kill_suspensionfailed";
    expect(explain(lost)).toEqual({
      headline: "House Vote Fell Short",
      detail:
        "The House voted on this proposed constitutional amendment, and it fell short of the two-thirds it needed. The House could vote on it again, but it would need two-thirds then too.",
    });
    expect(explain(lost, { ended: true }).detail).toBe(
      "The House voted on this proposed constitutional amendment, and it fell short of the two-thirds it needed. It didn't pass before that Congress ended.",
    );
  });

  it.each([
    [
      "fail_originating_house",
      "House Vote Fell Short",
      "The House voted on this proposed constitutional amendment, and it fell short of the two-thirds it needed.",
    ],
    [
      "fail_originating_senate",
      "Senate Vote Fell Short",
      "The Senate voted on this proposed constitutional amendment, and it fell short of the two-thirds it needed.",
    ],
    [
      "fail_second_house",
      "House Vote Fell Short",
      "The Senate passed this proposed constitutional amendment, but the vote in the House fell short of the two-thirds it needed.",
    ],
    [
      "fail_second_senate",
      "Senate Vote Fell Short",
      "The House passed this proposed constitutional amendment, but the vote in the Senate fell short of the two-thirds it needed.",
    ],
  ])("wasn't voted down by a majority: %s", (status, headline, detail) => {
    expect(explain(status)).toEqual({ headline, detail });
  });

  it("says when a chamber set it aside without a vote", () => {
    expect(explain("fail_originating_house", { setAside: "tabled" })).toEqual({
      headline: "Tabled in the House",
      detail:
        "The House set this proposed constitutional amendment aside without a vote on the amendment itself, which ends it.",
    });
  });

  it("ends its route with the states", () => {
    const labels = (measure: Measure) =>
      getJourneySteps(measure, "introduced").map((s) => s.label);
    expect(labels(amendment("senate"))).toEqual([
      "Introduced",
      "Reported by Committee",
      "Passed Senate",
      "Passed House",
      "Ratification by 38 states",
    ]);
    expect(labels(ordinary("senate_joint_resolution"))).toEqual([
      "Introduced",
      "Reported by Committee",
      "Passed Senate",
      "Passed House",
      "Presidential signature",
      "Became Law",
    ]);
  });

  it("is never on its way to a signature or into law", () => {
    for (const chamber of ["house", "senate"] as const) {
      for (const status of [
        "introduced",
        "reported",
        "pass_over_house",
        "pass_over_senate",
        "pass_back_house",
        "pass_back_senate",
        "passed_bill",
        "conference_passed_senate",
        "prov_kill_suspensionfailed",
        "prov_kill_cloturefailed",
        "prov_kill_pingpongfail",
        "fail_originating_house",
        "fail_originating_senate",
        "fail_second_house",
        "fail_second_senate",
      ]) {
        for (const ended of [false, true]) {
          const { headline, detail } = getStatusExplanation(
            amendment(chamber),
            status,
            { ended },
          );
          const said = [
            headline,
            detail
              .replace("It doesn't go to the President.", "")
              .replace("the states, not the President,", "the states,"),
            ...getJourneySteps(amendment(chamber), status).flatMap((s) => [
              s.label,
              s.description,
            ]),
          ].join(" ");
          expect(said, `${chamber} ${status}`).not.toMatch(
            /President|\blaw\b|\bsign|veto|normal procedures/i,
          );
        }
      }
    }
  });
});
