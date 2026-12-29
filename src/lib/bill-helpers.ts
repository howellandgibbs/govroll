// Human-readable helpers for bill types and statuses. Client components import
// this file, so what a bill's action log says lives in bill-stage instead.

import type { Chamber } from "./bill-events";

/**
 * Format a journey-step date in UTC, not the viewer's local timezone.
 *
 * Action dates are stored as UTC midnight (e.g. 2026-04-13T00:00:00Z). When
 * rendered with `dayjs(iso).format(…)` they get shifted into local time, so
 * a US viewer sees "Apr 12" for an Apr 13 action. We always want the
 * calendar date that Congress.gov reports, so format in UTC.
 */
export function formatJourneyDate(
  iso: string,
  style: "short" | "long",
): string {
  const d = new Date(iso);
  const options: Intl.DateTimeFormatOptions =
    style === "long"
      ? { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }
      : { month: "short", day: "numeric", timeZone: "UTC" };
  return new Intl.DateTimeFormat("en-US", options).format(d);
}

export interface JourneyStep {
  label: string;
  description: string;
  status: "completed" | "current" | "upcoming" | "failed";
  date?: string;
  detail?: string;
}

interface BillTypeInfo {
  label: string;
  shortLabel: string;
  description: string;
  becomesLaw: boolean;
}

const BILL_TYPES: Record<string, BillTypeInfo> = {
  house_bill: {
    label: "House Bill",
    shortLabel: "H.R.",
    description:
      "A proposed law introduced in the House of Representatives. Must pass both chambers of Congress and be signed by the President to become law.",
    becomesLaw: true,
  },
  senate_bill: {
    label: "Senate Bill",
    shortLabel: "S.",
    description:
      "A proposed law introduced in the Senate. Must pass both chambers of Congress and be signed by the President to become law.",
    becomesLaw: true,
  },
  house_resolution: {
    label: "House Resolution",
    shortLabel: "H.Res.",
    description:
      "A measure addressing internal House matters or expressing the sentiment of the House. Only needs to pass the House — it does not go to the Senate or the President, and does not become law.",
    becomesLaw: false,
  },
  senate_resolution: {
    label: "Senate Resolution",
    shortLabel: "S.Res.",
    description:
      "A measure addressing internal Senate matters or expressing the sentiment of the Senate. Only needs to pass the Senate — it does not go to the House or the President, and does not become law.",
    becomesLaw: false,
  },
  house_joint_resolution: {
    label: "House Joint Resolution",
    shortLabel: "H.J.Res.",
    description:
      "Functions like a bill and can become law. Also used to propose constitutional amendments, which require a two-thirds vote in both chambers.",
    becomesLaw: true,
  },
  senate_joint_resolution: {
    label: "Senate Joint Resolution",
    shortLabel: "S.J.Res.",
    description:
      "Functions like a bill and can become law. Also used to propose constitutional amendments, which require a two-thirds vote in both chambers.",
    becomesLaw: true,
  },
  house_concurrent_resolution: {
    label: "House Concurrent Resolution",
    shortLabel: "H.Con.Res.",
    description:
      "Expresses the shared position of both chambers on a matter. Must pass both the House and Senate, but does not go to the President and does not become law.",
    becomesLaw: false,
  },
  senate_concurrent_resolution: {
    label: "Senate Concurrent Resolution",
    shortLabel: "S.Con.Res.",
    description:
      "Expresses the shared position of both chambers on a matter. Must pass both the House and Senate, but does not go to the President and does not become law.",
    becomesLaw: false,
  },
};

export function getBillTypeInfo(billType: string): BillTypeInfo {
  return (
    BILL_TYPES[billType] || {
      label: billType
        .replace(/_/g, " ")
        .replace(/\b\w/g, (c) => c.toUpperCase()),
      shortLabel: billType,
      description: "A piece of legislation before Congress.",
      becomesLaw: false,
    }
  );
}

/** What it takes to know how a measure is adopted. The type alone can't say:
 *  see isConstitutionalAmendment. */
export interface Measure {
  billType: string;
  title: string;
}

/** An amendment's official title: "Proposing an amendment to the Constitution of
 *  the United States to …". */
const PROPOSES_AMENDMENT =
  /\bpropos(?:e|ing)\b.*(?:\bamendments?\b.*\bconstitution\b|\bconstitutional amendments?\b)/i;

/** The short title Congress.gov gives a few instead: "Every Vote Counts
 *  Amendment". The capitals tell it from "Removing the deadline for the
 *  ratification of the Equal Rights Amendment", which proposes nothing. */
const AMENDMENT_NAME =
  /^(?:(?:[A-Z]\S*|a|and|for|in|of|on|the|to) )+Amendment(?: of \d{4})?\.?$/;

/**
 * Whether a measure proposes an amendment to the Constitution. One needs
 * two-thirds of the vote in each chamber, then 38 of the 50 states. The
 * President has no part in it, and it never becomes a law (Article V).
 *
 * Congress numbers them with its other joint resolutions, so only the title
 * tells them apart. No other type counts, whatever its title says: H.R. 37 of
 * the 119th is a bill, and H.Res. 801 sets the terms for debating an amendment.
 *
 * Checked against the official titles and summaries of the 2,484 joint
 * resolutions from 2003 to 2026. It misses two amendments, S.J.Res. 30
 * ("Marriage resolution") and 35 ("to repeal the seventeenth article of
 * amendment") of the 108th, and takes nothing else for one.
 */
export function isConstitutionalAmendment({
  billType,
  title,
}: Measure): boolean {
  return (
    billType.endsWith("joint_resolution") &&
    (PROPOSES_AMENDMENT.test(title) || AMENDMENT_NAME.test(title))
  );
}

/** What to call a measure mid-sentence: "This bill has …". */
function measureNoun(measure: Measure): string {
  if (isConstitutionalAmendment(measure)) {
    return "proposed constitutional amendment";
  }
  const { billType } = measure;
  if (billType.endsWith("joint_resolution")) return "joint resolution";
  if (billType.endsWith("concurrent_resolution"))
    return "concurrent resolution";
  return billType.endsWith("resolution") ? "resolution" : "bill";
}

export function isSimpleResolution(billType: string): boolean {
  return billType === "house_resolution" || billType === "senate_resolution";
}

export function isConcurrentResolution(billType: string): boolean {
  return (
    billType === "house_concurrent_resolution" ||
    billType === "senate_concurrent_resolution"
  );
}

function getOriginChamber(billType: string): string {
  return billType.startsWith("house") ? "House" : "Senate";
}

function getOtherChamber(billType: string): string {
  return billType.startsWith("house") ? "Senate" : "House";
}

interface StatusPosition {
  stepIndex: number;
  isFailed: boolean;
}

/**
 * Maps a GovTrack current_status + billType to the correct journey step index
 * and whether the bill died at that step.
 *
 * For bills/joint resolutions (4-step journey):
 *   0: Introduced  1: Passed Origin  2: Passed Other  3: Became Law
 *
 * Key insight: `pass_over_house` means "passed the House" regardless of bill
 * origin. For a house_bill that's step 1 (origin); for a senate_bill it's
 * step 2 (other chamber). Same logic inverted for `pass_over_senate`.
 */
function getStatusPosition(
  currentStatus: string,
  billType: string,
): StatusPosition {
  const originIsHouse = billType.startsWith("house");

  // Enacted — all steps completed
  if (currentStatus.startsWith("enacted_"))
    return { stepIndex: Infinity, isFailed: false };

  // Passed both chambers, awaiting president
  if (
    currentStatus === "passed_bill" ||
    currentStatus.startsWith("conference_")
  )
    return { stepIndex: 3, isFailed: false };

  // Concurrent resolution cleared both chambers — it doesn't go to the
  // President, so all of its steps are complete.
  if (currentStatus === "passed_concurrentres")
    return { stepIndex: Infinity, isFailed: false };

  // Simple resolution cleared its origin — it's done, one chamber only.
  if (currentStatus === "passed_simpleres")
    return { stepIndex: Infinity, isFailed: false };

  // Passed one chamber
  if (currentStatus === "pass_over_house")
    return { stepIndex: originIsHouse ? 1 : 2, isFailed: false };
  if (currentStatus === "pass_over_senate")
    return { stepIndex: originIsHouse ? 2 : 1, isFailed: false };

  // Ping-pong — both chambers have acted, reconciling
  if (
    currentStatus === "pass_back_house" ||
    currentStatus === "pass_back_senate"
  )
    return { stepIndex: 2, isFailed: false };

  // Introduced / committee stage
  if (currentStatus === "introduced" || currentStatus === "reported")
    return { stepIndex: 0, isFailed: false };

  // --- Failed / killed statuses ---

  // Failed in a specific chamber
  if (currentStatus === "fail_originating_house")
    return { stepIndex: originIsHouse ? 1 : 2, isFailed: true };
  if (currentStatus === "fail_originating_senate")
    return { stepIndex: originIsHouse ? 2 : 1, isFailed: true };
  if (
    currentStatus === "fail_second_house" ||
    currentStatus === "fail_second_senate"
  )
    return { stepIndex: 2, isFailed: true };

  // Cloture failure is always Senate; suspension failure is always House
  if (currentStatus === "prov_kill_cloturefailed")
    return { stepIndex: originIsHouse ? 2 : 1, isFailed: true };
  if (currentStatus === "prov_kill_suspensionfailed")
    return { stepIndex: originIsHouse ? 1 : 2, isFailed: true };

  // Ping-pong reconciliation failure
  if (currentStatus === "prov_kill_pingpongfail")
    return { stepIndex: 2, isFailed: true };

  // Presidential veto and veto-related failures
  if (
    currentStatus === "prov_kill_veto" ||
    currentStatus === "vetoed_pocket" ||
    currentStatus.startsWith("vetoed_override_fail_")
  )
    return { stepIndex: 3, isFailed: true };

  // Fallback — treat unknown as introduced
  return { stepIndex: 0, isFailed: false };
}

/**
 * Position mapping for the six-stop bill route (Roll Call): Introduced →
 * Reported by Committee → Passed origin → Passed other → Presidential
 * signature → Became Law. Resolutions keep their shorter templates and the
 * legacy mapping above.
 *
 * The returned index marks the last stop the bill has CLEARED — the route
 * renders it as the gold "current position" node, so `passed_bill` sits on
 * "Presidential signature" (it is at the President's desk), and a veto is
 * that same stop failed.
 */
function getBillStatusPosition(
  currentStatus: string,
  billType: string,
): StatusPosition {
  const originIsHouse = billType.startsWith("house");
  const passedOrigin = 2;
  const passedOther = 3;

  if (currentStatus.startsWith("enacted_"))
    return { stepIndex: Infinity, isFailed: false };

  // Passed both chambers, at the President's desk
  if (
    currentStatus === "passed_bill" ||
    currentStatus.startsWith("conference_")
  )
    return { stepIndex: 4, isFailed: false };

  if (currentStatus === "pass_over_house")
    return {
      stepIndex: originIsHouse ? passedOrigin : passedOther,
      isFailed: false,
    };
  if (currentStatus === "pass_over_senate")
    return {
      stepIndex: originIsHouse ? passedOther : passedOrigin,
      isFailed: false,
    };

  // Ping-pong — both chambers have acted, reconciling
  if (
    currentStatus === "pass_back_house" ||
    currentStatus === "pass_back_senate"
  )
    return { stepIndex: passedOther, isFailed: false };

  if (currentStatus === "reported") return { stepIndex: 1, isFailed: false };
  if (currentStatus === "introduced") return { stepIndex: 0, isFailed: false };

  // --- Failed / killed statuses ---
  if (currentStatus === "fail_originating_house")
    return {
      stepIndex: originIsHouse ? passedOrigin : passedOther,
      isFailed: true,
    };
  if (currentStatus === "fail_originating_senate")
    return {
      stepIndex: originIsHouse ? passedOther : passedOrigin,
      isFailed: true,
    };
  if (
    currentStatus === "fail_second_house" ||
    currentStatus === "fail_second_senate"
  )
    return { stepIndex: passedOther, isFailed: true };

  // Cloture failure is always Senate; suspension failure is always House
  if (currentStatus === "prov_kill_cloturefailed")
    return {
      stepIndex: originIsHouse ? passedOther : passedOrigin,
      isFailed: true,
    };
  if (currentStatus === "prov_kill_suspensionfailed")
    return {
      stepIndex: originIsHouse ? passedOrigin : passedOther,
      isFailed: true,
    };

  if (currentStatus === "prov_kill_pingpongfail")
    return { stepIndex: passedOther, isFailed: true };

  // Presidential veto and veto-related failures die at the signature stop
  if (
    currentStatus === "prov_kill_veto" ||
    currentStatus === "vetoed_pocket" ||
    currentStatus.startsWith("vetoed_override_fail_")
  )
    return { stepIndex: 4, isFailed: true };

  return { stepIndex: 0, isFailed: false };
}

function markSteps(
  steps: Omit<JourneyStep, "status">[],
  position: StatusPosition,
): JourneyStep[] {
  // For enacted bills, stepIndex is Infinity so all steps are completed
  const completedUpTo = Math.min(position.stepIndex, steps.length);

  return steps.map((step, i) => ({
    ...step,
    status:
      position.isFailed && i === completedUpTo
        ? "failed"
        : i < completedUpTo
          ? "completed"
          : i === completedUpTo
            ? "current"
            : "upcoming",
  }));
}

export function getJourneySteps(
  measure: Measure,
  currentStatus: string,
): JourneyStep[] {
  const { billType } = measure;
  const origin = getOriginChamber(billType);
  const position = getStatusPosition(currentStatus, billType);

  if (isSimpleResolution(billType)) {
    const steps = [
      { label: "Introduced", description: `Filed in the ${origin}` },
      { label: `Passed ${origin}`, description: `Adopted by the ${origin}` },
    ];
    return markSteps(steps, position);
  }

  if (isConcurrentResolution(billType)) {
    const other = getOtherChamber(billType);
    const steps = [
      { label: "Introduced", description: `Filed in the ${origin}` },
      { label: `Passed ${origin}`, description: `Adopted by the ${origin}` },
      { label: `Passed ${other}`, description: `Adopted by the ${other}` },
    ];
    return markSteps(steps, position);
  }

  // Bills and joint resolutions — the six-stop route (Roll Call §8):
  // a bill is a route with fixed stops and a terminus. A constitutional
  // amendment has five, with the states where a bill has the President.
  const other = getOtherChamber(billType);
  const steps = [
    { label: "Introduced", description: `Filed in the ${origin}` },
    {
      label: "Reported by Committee",
      description: "Advanced out of committee",
    },
    { label: `Passed ${origin}`, description: `Approved by the ${origin}` },
    { label: `Passed ${other}`, description: `Approved by the ${other}` },
    ...(isConstitutionalAmendment(measure)
      ? [RATIFICATION]
      : presidentialStops(currentStatus)),
  ];

  return markSteps(steps, getBillStatusPosition(currentStatus, billType));
}

/** Where an amendment's route ends. The 38th state's ratification is what makes
 *  it part of the Constitution, so nothing comes after. */
export const RATIFICATION = {
  label: "Ratification by 38 states",
  description: "It becomes part of the Constitution if 38 of the 50 ratify it",
};

/** A bill's last two stops. Three laws of the 119th Congress were never signed,
 *  so "Presidential signature" can't be a cleared stop on every law's route. */
function presidentialStops(
  currentStatus: string,
): Omit<JourneyStep, "status">[] {
  if (currentStatus === "enacted_tendayrule") {
    return [
      {
        label: "Sent to the President",
        description: "The President didn't sign it",
      },
      { label: "Became Law", description: "Became law without a signature" },
    ];
  }
  if (currentStatus === "enacted_veto_override") {
    return [
      {
        label: "Sent to the President",
        description: "Vetoed by the President",
      },
      { label: "Became Law", description: "Congress overrode the veto" },
    ];
  }
  const vetoed =
    currentStatus === "prov_kill_veto" || currentStatus.startsWith("vetoed_");
  return [
    {
      label: "Presidential signature",
      description: vetoed
        ? "Vetoed by the President"
        : "Awaiting the President's signature",
    },
    { label: "Became Law", description: "Signed by the President" },
  ];
}

/** What a bill's history adds to its status. Leave a field out when it isn't
 *  known, and the wording stays general. */
export interface StatusFacts {
  /** Its Congress ended before it could finish. */
  ended?: boolean;
  /** The day it reached the President, or null if it hasn't yet. */
  presentedOn?: string | null;
  /** The President's time to sign or veto it is up. */
  overdue?: boolean;
  /** The chamber that has asked for a conference committee. */
  conferenceAskedBy?: Chamber;
  /** The chamber that voted down the other one's version. */
  rejectedBy?: Chamber;
  /** How it was set aside, if it wasn't voted down. */
  setAside?: "tabled" | "postponed";
}

interface StatusExplanation {
  headline: string;
  detail: string;
}

export function getStatusExplanation(
  measure: Measure,
  currentStatus: string,
  facts: StatusFacts = {},
): StatusExplanation {
  const special =
    isConstitutionalAmendment(measure) &&
    explainAmendment(measure, currentStatus, facts);
  if (special) return special;

  const { billType } = measure;
  const noun = measureNoun(measure);
  const origin = getOriginChamber(billType);
  const other = getOtherChamber(billType);

  if (currentStatus === "introduced") {
    const headline = `Introduced in the ${origin}`;
    if (facts.ended) {
      return {
        headline,
        // Not "but didn't pass": for most older bills we have no action log, and
        // some did, like the American Health Care Act of 2017.
        detail: `This ${noun} was introduced in the ${origin}. That Congress has ended, so it can't go any further.`,
      };
    }
    if (isSimpleResolution(billType)) {
      return {
        headline,
        detail: `This ${noun} has been filed and is awaiting consideration. It only needs to pass the ${origin} to take effect.`,
      };
    }
    if (isConcurrentResolution(billType)) {
      return {
        headline,
        detail: `This ${noun} has been filed. It will need to pass both the ${origin} and the ${other}.`,
      };
    }
    return {
      headline,
      detail: `This ${noun} has been filed and is working its way through Congress. It will need to pass both the ${origin} and the ${other}, then be signed by the President to become law.`,
    };
  }

  if (currentStatus === "passed_simpleres") {
    return {
      headline: `Passed the ${origin}`,
      detail: `This resolution has been adopted by the ${origin}. As a simple resolution, it did not need the other chamber's approval or the President's signature — so it's complete.`,
    };
  }

  if (currentStatus === "passed_concurrentres") {
    return {
      headline: "Passed both chambers",
      detail: `This concurrent resolution has been adopted by both the ${origin} and the ${other}. It does not require the President's signature.`,
    };
  }

  if (hasPassedCongress(currentStatus)) {
    return {
      headline: "Passed Congress",
      detail: `This ${noun} has passed both the ${origin} and the ${other}. ${nextWithPresident(facts)}`,
    };
  }

  if (currentStatus === "enacted_signed") {
    return {
      headline: "Signed into law",
      detail: `The President has signed this ${noun}. It is now the law of the land.`,
    };
  }

  if (currentStatus === "enacted_tendayrule") {
    return {
      headline: "Became law (unsigned)",
      detail: `The President did not sign this ${noun} within 10 days while Congress was in session, so it automatically became law.`,
    };
  }

  if (currentStatus === "enacted_veto_override") {
    return {
      headline: "Enacted — veto overridden",
      detail: `The President vetoed this ${noun}, but Congress overrode the veto with a two-thirds vote in both chambers. It is now law.`,
    };
  }

  // Reported out of committee
  if (currentStatus === "reported") {
    return {
      headline: "Reported by Committee",
      detail: facts.ended
        ? `A committee in the ${origin} sent this ${noun} on for a vote. That Congress has ended, so it can't go any further.`
        : `A committee in the ${origin} has reviewed this ${noun} and reported it to the full chamber for consideration.`,
    };
  }

  // Passed one chamber
  if (currentStatus === "pass_over_house") {
    return {
      headline: "Passed the House",
      detail: facts.ended
        ? `The House passed this ${noun}, but the Senate didn't before that Congress ended.`
        : `This ${noun} has been approved by the House of Representatives and is now before the Senate.`,
    };
  }
  if (currentStatus === "pass_over_senate") {
    return {
      headline: "Passed the Senate",
      detail: facts.ended
        ? `The Senate passed this ${noun}, but the House didn't before that Congress ended.`
        : `This ${noun} has been approved by the Senate and is now before the House of Representatives.`,
    };
  }

  // Ping-pong (pass back with amendments)
  if (
    currentStatus === "pass_back_house" ||
    currentStatus === "pass_back_senate"
  ) {
    const last = currentStatus === "pass_back_house" ? "House" : "Senate";
    const next = last === "House" ? "Senate" : "House";
    const headline = `Passed ${last} (with changes)`;
    if (facts.ended) {
      return {
        headline,
        detail: `The House and the Senate passed different versions of this ${noun} and hadn't agreed on one when that Congress ended.`,
      };
    }
    if (facts.conferenceAskedBy) {
      return {
        headline,
        detail: `The House and the Senate passed different versions of this ${noun}. The ${facts.conferenceAskedBy} has asked for a conference committee to settle the differences.`,
      };
    }
    return {
      headline,
      detail: `The ${last} passed an amended version of this ${noun}. The ${next} must now decide whether to accept the changes or request further negotiation.`,
    };
  }

  // Provisional kills (bill is stalled but could be revived)
  if (currentStatus === "prov_kill_cloturefailed") {
    return {
      headline: "Blocked by Filibuster",
      detail: `The Senate fell short of the votes needed to end debate on this ${noun}, so it couldn't come to a final vote. ${facts.ended ? "It didn't pass before that Congress ended." : "It is effectively stalled but could be brought up again."}`,
    };
  }
  if (currentStatus === "prov_kill_suspensionfailed") {
    return {
      headline: "Fast-Track Vote Failed",
      detail: `The House tried to pass this ${noun} through its fast-track process, which needs two-thirds of the vote, and fell short. ${facts.ended ? "It didn't pass before that Congress ended." : "It could still be brought up under normal procedures."}`,
    };
  }
  if (currentStatus === "prov_kill_pingpongfail") {
    const what = facts.rejectedBy
      ? `The ${facts.rejectedBy} voted down the ${facts.rejectedBy === "House" ? "Senate" : "House"}'s version of this ${noun}`
      : `The House and the Senate passed different versions of this ${noun}, and one voted the other's down`;
    return {
      headline: facts.rejectedBy
        ? `${facts.rejectedBy} Rejected Changes`
        : "Changes Rejected",
      detail: facts.ended
        ? `${what}. They hadn't agreed on one when that Congress ended.`
        : `${what}. The two chambers can still try to agree on another one.`,
    };
  }
  if (currentStatus === "prov_kill_veto") {
    return {
      headline: "Vetoed by the President",
      detail: facts.ended
        ? `The President vetoed this ${noun}, and Congress didn't override the veto before it ended.`
        : `The President has vetoed this ${noun}. Congress can attempt to override the veto with a two-thirds vote in both chambers.`,
    };
  }

  // Hard failures
  if (
    currentStatus === "fail_originating_house" ||
    currentStatus === "fail_originating_senate"
  ) {
    const chamber =
      currentStatus === "fail_originating_house" ? "House" : "Senate";
    if (facts.setAside) {
      const itself = isConstitutionalAmendment(measure) ? "amendment" : noun;
      return {
        headline: `${facts.setAside === "tabled" ? "Tabled" : "Set Aside"} in the ${chamber}`,
        detail: `The ${chamber} set this ${noun} aside without a vote on the ${itself} itself, which ends it.`,
      };
    }
    return {
      headline: `Failed in the ${chamber}`,
      detail: `This ${noun} was voted down in the ${chamber === "House" ? "House of Representatives" : "Senate"}.`,
    };
  }
  if (currentStatus === "fail_second_house") {
    return {
      headline: "Failed in the House",
      detail: `This ${noun} passed the Senate but was voted down in the House of Representatives.`,
    };
  }
  if (currentStatus === "fail_second_senate") {
    return {
      headline: "Failed in the Senate",
      detail: `This ${noun} passed the House but was voted down in the Senate.`,
    };
  }

  // Veto-related
  if (currentStatus === "vetoed_pocket") {
    return {
      headline: "Pocket Vetoed",
      detail: `The President did not sign this ${noun} and Congress adjourned within 10 days, resulting in a pocket veto. A pocket veto cannot be overridden.`,
    };
  }
  if (currentStatus.startsWith("vetoed_override_fail_")) {
    return {
      headline: "Veto Override Failed",
      detail: `The President vetoed this ${noun}, and Congress attempted to override the veto but failed to achieve the required two-thirds majority.`,
    };
  }

  // Fallback
  return {
    headline: currentStatus
      .replace(/_/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase()),
    detail: `This ${noun} is currently in the legislative process.`,
  };
}

/**
 * Where a proposed constitutional amendment stands, in the states where what's
 * true of a bill isn't true of it. Null in the rest.
 */
function explainAmendment(
  measure: Measure,
  currentStatus: string,
  facts: StatusFacts,
): StatusExplanation | null {
  const noun = measureNoun(measure);
  const origin = getOriginChamber(measure.billType);
  const other = getOtherChamber(measure.billType);

  if (currentStatus === "introduced" && !facts.ended) {
    return {
      headline: `Introduced in the ${origin}`,
      detail: `This ${noun} has been filed and is working its way through Congress. It will need two-thirds of the vote in both the ${origin} and the ${other}, then ratification by 38 of the 50 states, to become part of the Constitution. It doesn't go to the President.`,
    };
  }

  // The end of the Congress that passed it changes nothing. The 27th Amendment
  // was with the states for 202 years.
  if (hasPassedCongress(currentStatus)) {
    return {
      headline: "Passed Congress",
      detail: `This ${noun} has passed both the ${origin} and the ${other}. It goes to the states, not the President, and becomes part of the Constitution if 38 of the 50 ratify it. We don't track how many have.`,
    };
  }

  // A lost vote. Many of these got a majority, so they weren't voted down, and
  // no other kind of vote would have asked for less than two-thirds.
  if (currentStatus === "prov_kill_suspensionfailed") {
    return {
      headline: "House Vote Fell Short",
      detail: `The House voted on this ${noun}, and it fell short of the two-thirds it needed. ${facts.ended ? "It didn't pass before that Congress ended." : "The House could vote on it again, but it would need two-thirds then too."}`,
    };
  }
  if (currentStatus.startsWith("fail_") && !facts.setAside) {
    const inHouse = currentStatus.endsWith("_house");
    const chamber = inHouse ? "House" : "Senate";
    return {
      headline: `${chamber} Vote Fell Short`,
      detail: currentStatus.startsWith("fail_second_")
        ? `The ${inHouse ? "Senate" : "House"} passed this ${noun}, but the vote in the ${chamber} fell short of the two-thirds it needed.`
        : `The ${chamber} voted on this ${noun}, and it fell short of the two-thirds it needed.`,
    };
  }

  return null;
}

/** Whether both chambers have agreed on it. `conference_*` is GovTrack's name
 *  for a bill they agreed to after a conference. Only rows imported before Oct
 *  2026 carry it. */
export function hasPassedCongress(status: string): boolean {
  return status === "passed_bill" || status.startsWith("conference_");
}

/** What happens to a bill once both chambers have agreed on it. */
function nextWithPresident(facts: StatusFacts): string {
  if (facts.ended) return "It didn't become law.";
  if (facts.presentedOn === undefined) {
    return "From there it goes to the President, to be signed into law or vetoed.";
  }
  if (facts.presentedOn === null) {
    return "It goes to the President next, to be signed into law or vetoed.";
  }
  const arrived = `It reached the President on ${formatJourneyDate(facts.presentedOn, "long")}.`;
  const lastDay = formatJourneyDate(lastDayToSign(facts.presentedOn), "long");
  return facts.overdue
    ? `${arrived} The deadline to sign or veto it was ${lastDay}, and we don't have the outcome yet.`
    : `${arrived} The President has until ${lastDay}, to sign or veto it. With neither, it becomes law unless Congress has adjourned.`;
}

/**
 * The President's last day to sign or veto a bill that arrived on `presentedOn`
 * ("YYYY-MM-DD"): the tenth after it, not counting Sundays (Constitution,
 * Article I, Section 7). Holidays count.
 */
export function lastDayToSign(presentedOn: string): string {
  const day = new Date(`${presentedOn}T00:00:00Z`);
  for (let left = 10; left > 0; ) {
    day.setUTCDate(day.getUTCDate() + 1);
    if (day.getUTCDay() !== 0) left--;
  }
  return day.toISOString().slice(0, 10);
}
