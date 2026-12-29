/**
 * What each chamber did with a bill, for the panel that lists how the visitor's
 * representatives voted on it.
 *
 * Most bills pass by voice vote or unanimous consent, which leave no record of
 * how each member voted. So "no votes from your representatives" is usually a
 * fact about Congress, not about them, and the panel says so.
 *
 * What happened comes from the bill's action log. This once went by whether we
 * held any member votes: with none, readers were told that no record existed,
 * though for nearly every vote before April 2024 we just hadn't loaded it.
 */
import {
  readBillHistory,
  storedActionRows,
  type BillEvent,
} from "./bill-events";
import { isConstitutionalAmendment, type Measure } from "./bill-helpers";
import { stoppedByCongressEnd } from "./momentum";
import {
  checkStoredStatus,
  isDefeat,
  showsDefeat,
} from "./reconcile-bill-status";
import { readRollCallResult } from "./roll-call-result";

export type ChamberName = "house" | "senate";

/**
 * - `passed_with_rollcall`: it passed, and we have member votes on passage.
 * - `passed_without_rollcall`: it passed, and we have none. `how` says why.
 * - `rejected`: it voted on the bill, or on a step the bill needed, and the
 *   bill didn't get through.
 * - `voted`: we have member votes on passage, and the log doesn't say yet how
 *   the vote came out.
 * - `pending`: it hasn't voted on passage.
 */
export type ChamberPassageStatus =
  | "passed_with_rollcall"
  | "passed_without_rollcall"
  | "rejected"
  | "voted"
  | "pending";

/**
 * Why a chamber rejected the bill. The reasons map to materially
 * different parliamentary situations and the UI surfaces different
 * copy for each.
 *
 * - `passage`: chamber voted directly on the bill and voted it down.
 * - `cloture`: Senate only. Cloture motion to end debate failed to
 *   reach 60 votes; the bill is filibustered and stuck unless
 *   cloture succeeds in a later attempt.
 * - `suspension`: House only. Suspension of the rules (a fast-track
 *   procedure that requires 2/3) failed; the bill could come back
 *   under regular order.
 * - `tabled`: set aside, which ends it without a vote on the bill itself.
 * - `postponed`: set aside for good, which ends it the same way.
 * - `changes`: passed a version of its own, then voted down the other
 *   chamber's.
 */
export type RejectionReason =
  | "passage"
  | "cloture"
  | "suspension"
  | "tabled"
  | "postponed"
  | "changes";

type UnrecordedVote = "voice" | "consent";
/** `rule`: under the terms of another resolution, without its own vote. */
export type DecisionMethod = "recorded" | UnrecordedVote | "rule";

export interface ChamberPassage {
  chamber: ChamberName;
  status: ChamberPassageStatus;
  /** How many passage-type roll calls we have for this chamber. */
  passageRollCallCount: number;
  /** How many procedural/amendment/cloture roll calls we have. These
   * aren't passage, but serve as accountability signals when final
   * passage was by voice / UC. */
  proceduralRollCallCount: number;
  /** Only set when status === "rejected". Tells the UI which
   * parliamentary situation produced the rejection. */
  rejectionReason?: RejectionReason;
  /** How the chamber passed or rejected it. Left out when the log doesn't say,
   * and when we have the votes themselves to show. */
  how?: DecisionMethod;
  /** How it had passed an earlier version, when `how` is "rule" because
   * another resolution settled the last changes. */
  earlier?: UnrecordedVote;
  /** The official count, when `how` is "recorded". */
  count?: { yeas: number; nays: number };
  /** Its Congress ended before the bill got through, so nothing more can
   * happen to it. */
  ended?: boolean;
  /** It proposes to amend the Constitution, so any vote to pass it takes
   * two-thirds. */
  amendment?: boolean;
  /** Set on a "pending" chamber when we have no action log for a bill of an
   * ended Congress, so the chamber may have voted without our knowing. */
  unknown?: boolean;
}

export interface BillStatusInput {
  billType: string;
  currentStatus: string;
}

interface StoredAction {
  actionDate: Date;
  chamber: string | null;
  text: string;
  actionType: string | null;
}

export interface ChamberRollCalls {
  passage: number;
  procedural: number;
}

export interface RollCallCounts {
  house: ChamberRollCalls;
  senate: ChamberRollCalls;
}

const BOTH_CHAMBERS_PASSED_STATUSES = new Set([
  "passed_bill",
  "pass_back_house",
  "pass_back_senate",
  // Concurrent resolutions (sconres / hconres) require agreement in both
  // chambers. They don't go to the President, so they never reach
  // `enacted_*` — `passed_concurrentres` is the terminal "passed" state.
  "passed_concurrentres",
  // Each passed a version, and one voted down the other's.
  "prov_kill_pingpongfail",
]);

function bothChambersPassed(currentStatus: string): boolean {
  return (
    currentStatus.startsWith("enacted_") ||
    currentStatus.startsWith("vetoed") ||
    currentStatus.startsWith("prov_kill_veto") ||
    currentStatus.startsWith("conference_") ||
    BOTH_CHAMBERS_PASSED_STATUSES.has(currentStatus)
  );
}

function originChamber(billType: string): ChamberName | null {
  if (billType.startsWith("house")) return "house";
  if (billType.startsWith("senate")) return "senate";
  return null;
}

/**
 * If `chamber` rejected the bill, return the reason. Otherwise null.
 *
 * Rejections we recognize:
 * - `fail_originating_house|senate`: chamber that introduced the bill
 *   voted on passage and lost. Only the named chamber rejected.
 * - `fail_second_house|senate`: bill cleared its origin chamber, then
 *   the second chamber voted on passage and lost. Only the named
 *   chamber rejected (origin already passed).
 * - `prov_kill_cloturefailed`: Senate cloture failed. Always Senate
 *   regardless of bill origin.
 * - `prov_kill_suspensionfailed`: House suspension-of-the-rules failed.
 *   Always House regardless of bill origin.
 * - `prov_kill_pingpongfail`: one chamber voted down the other's version.
 *   Only `setback`, the event in the log, says which.
 *
 * Note: this function reports per-chamber rejection, not bill-level
 * disposition. A house_bill with cloture failed has the House passing
 * AND the Senate rejecting — both are real signals.
 */
function chamberRejection(
  chamber: ChamberName,
  bill: BillStatusInput,
  setback?: BillEvent,
): RejectionReason | null {
  switch (bill.currentStatus) {
    case "fail_originating_house":
    case "fail_second_house":
    case "fail_originating_senate":
    case "fail_second_senate":
      if (!bill.currentStatus.endsWith(chamber)) return null;
      return setback?.kind === "failed" &&
        (setback.how === "tabled" || setback.how === "postponed")
        ? setback.how
        : "passage";
    case "prov_kill_cloturefailed":
      return chamber === "senate" ? "cloture" : null;
    case "prov_kill_suspensionfailed":
      return chamber === "house" ? "suspension" : null;
    case "prov_kill_pingpongfail":
      return setback?.kind === "rejected" &&
        setback.chamber.toLowerCase() === chamber
        ? "changes"
        : null;
    default:
      return null;
  }
}

function chamberHasPassed(
  chamber: ChamberName,
  bill: BillStatusInput,
): boolean {
  if (bothChambersPassed(bill.currentStatus)) return true;

  const origin = originChamber(bill.billType);

  if (origin === chamber) {
    // Origin chamber passes before it can cross over.
    // `passed_simpleres` is the terminal state for simple resolutions
    // (sres / hres) — they're agreed to in the origin chamber and never
    // cross over to the other chamber.
    if (
      bill.currentStatus === "passed_house" ||
      bill.currentStatus === "pass_over_house" ||
      bill.currentStatus === "passed_senate" ||
      bill.currentStatus === "pass_over_senate" ||
      bill.currentStatus === "passed_simpleres"
    ) {
      return true;
    }
    // Bill cleared origin, then died in the second chamber. Origin
    // still passed and the user's reps in origin should see their
    // passage roll call.
    if (
      bill.currentStatus === "fail_second_house" ||
      bill.currentStatus === "fail_second_senate"
    ) {
      return true;
    }
    // Cross-chamber procedural kills: cloture is Senate-only and
    // suspension is House-only. If origin is the OTHER chamber, the
    // bill cleared origin first, then died in the procedure-owning
    // chamber — origin passed.
    if (bill.currentStatus === "prov_kill_cloturefailed" && chamber === "house")
      return true;
    if (
      bill.currentStatus === "prov_kill_suspensionfailed" &&
      chamber === "senate"
    )
      return true;
    return false;
  }

  // Non-origin chamber passes only if the bill crossed over and was
  // agreed there. Failure statuses (`fail_*`, `prov_kill_*`) are
  // handled by `chamberRejection`, not here.
  if (chamber === "senate") {
    return (
      bill.currentStatus === "passed_senate" ||
      bill.currentStatus === "pass_over_senate"
    );
  }
  if (chamber === "house") {
    return (
      bill.currentStatus === "passed_house" ||
      bill.currentStatus === "pass_over_house"
    );
  }
  return false;
}

/**
 * Whether this chamber is relevant to the bill at all — i.e. the bill
 * originates there, has reached it (via crossover or both-chamber
 * passage), or was rejected by it. Used to decide whether to surface
 * context notes / rep rows for senators when the bill is House-only
 * (for example).
 */
export function chamberIsRelevant(
  chamber: ChamberName,
  bill: BillStatusInput,
): boolean {
  const origin = originChamber(bill.billType);
  if (origin === chamber) return true;
  if (bothChambersPassed(bill.currentStatus)) return true;
  // Non-origin chamber that rejected the bill (failed second-chamber
  // passage, or owns the failed procedural step like Senate cloture or
  // House suspension) is still relevant — its reps voted on the bill.
  if (chamberRejection(chamber, bill) !== null) return true;
  // Non-origin chamber became relevant via crossover. The bill may be
  // pending there but its reps will have to act, so we surface the
  // chamber even before any vote.
  if (chamber === "senate") {
    return (
      bill.currentStatus === "passed_house" ||
      bill.currentStatus === "pass_over_house" ||
      bill.currentStatus === "passed_senate" ||
      bill.currentStatus === "pass_over_senate"
    );
  }
  if (chamber === "house") {
    return (
      bill.currentStatus === "passed_senate" ||
      bill.currentStatus === "pass_over_senate" ||
      bill.currentStatus === "passed_house" ||
      bill.currentStatus === "pass_over_house"
    );
  }
  return false;
}

/** Whether this is `chamber` agreeing to a version of the bill. Overriding a
 *  veto isn't: it had already passed. */
function isAgreement(e: BillEvent, chamber: ChamberName): boolean {
  return (
    (e.kind === "passed" ||
      e.kind === "accepted" ||
      e.kind === "amended" ||
      e.kind === "conference_agreed") &&
    e.chamber.toLowerCase() === chamber
  );
}

function methodIn(text: string): UnrecordedVote | "rule" | null {
  if (/\bvoice vote\b/i.test(text)) return "voice";
  if (/\bunanimous consent\b|\bwithout objection\b/i.test(text)) {
    return "consent";
  }
  if (/\bpursuant to (?:the provisions of )?H\. ?Res\b/i.test(text)) {
    return "rule";
  }
  return null;
}

/**
 * How a chamber took a decision, from the rows of the log that record it.
 *
 * It can take the same one twice, as when it passes a bill by voice vote and
 * later agrees to the other chamber's changes 372-51. The recorded vote is the
 * one worth telling.
 */
function howDecided(
  billType: string,
  actions: readonly StoredAction[],
  isDecision: (e: BillEvent) => boolean,
): Pick<ChamberPassage, "how" | "earlier" | "count"> {
  const rows = actions
    .filter((a) =>
      readBillHistory(billType, storedActionRows([a])).events.some(isDecision),
    )
    .sort((a, b) => b.actionDate.getTime() - a.actionDate.getTime());

  for (const row of rows) {
    const vote = readRollCallResult(row);
    if (vote) {
      return { how: "recorded", count: { yeas: vote.yeas, nays: vote.nays } };
    }
  }
  const methods = rows.flatMap(({ text }) => methodIn(text) ?? []);
  if (methods.length === 0) return {};
  const earlier = methods.find((m) => m !== "rule");
  return methods[0] === "rule" && earlier
    ? { how: "rule", earlier }
    : { how: methods[0] };
}

/**
 * Compute per-chamber passage status. Returns only chambers that are
 * relevant to the bill (i.e. origin, reached, or rejected), and any we hold
 * passage votes for.
 *
 * The status is the one the bill page shows: the stored one, corrected by the
 * action log. Votes and actions are fetched by separate jobs, so we can hold a
 * vote on passage before the log says how it came out. That's `voted`, and
 * never passed: a vote on passage can be lost.
 */
export function summarizeChamberPassage(
  stored: BillStatusInput &
    Measure & {
      congressNumber: number | null;
      latestActionDate: Date | null;
    },
  actions: readonly StoredAction[],
  rollCalls: RollCallCounts,
  now: Date = new Date(),
): ChamberPassage[] {
  const { billType } = stored;
  const { history, corrected } = checkStoredStatus(stored, actions);
  const bill = { billType, currentStatus: corrected ?? stored.currentStatus };
  const setback = isDefeat(bill.currentStatus)
    ? history.events.filter((e) => showsDefeat(bill.currentStatus, e)).at(-1)
    : undefined;
  const ended =
    stoppedByCongressEnd(bill.currentStatus, stored.congressNumber, now) !==
    null;

  const chambers: ChamberName[] = ["house", "senate"];
  const results: ChamberPassage[] = [];

  for (const chamber of chambers) {
    const { passage, procedural } = rollCalls[chamber];
    if (!chamberIsRelevant(chamber, bill) && passage === 0) continue;

    const base = {
      chamber,
      passageRollCallCount: passage,
      proceduralRollCallCount: procedural,
      ended,
      amendment: isConstitutionalAmendment(stored),
    };
    const rejection = chamberRejection(chamber, bill, setback);
    if (rejection) {
      results.push({
        ...base,
        status: "rejected",
        rejectionReason: rejection,
        ...howDecided(
          billType,
          actions,
          (e) =>
            e.kind === setback?.kind &&
            e.date === setback.date &&
            showsDefeat(bill.currentStatus, e),
        ),
      });
    } else if (!chamberHasPassed(chamber, bill)) {
      results.push(
        passage > 0
          ? { ...base, status: "voted" }
          : {
              ...base,
              status: "pending",
              unknown: ended && actions.length === 0,
            },
      );
    } else if (passage > 0) {
      // Only a passage-category roll call proves the chamber recorded
      // names on final disposition. Procedural roll calls (motion to
      // suspend, motion to recommit, cloture) happen even when the
      // final disposition itself was by voice / unanimous consent.
      results.push({ ...base, status: "passed_with_rollcall" });
    } else {
      results.push({
        ...base,
        status: "passed_without_rollcall",
        ...howDecided(billType, actions, (e) => isAgreement(e, chamber)),
      });
    }
  }

  return results;
}
