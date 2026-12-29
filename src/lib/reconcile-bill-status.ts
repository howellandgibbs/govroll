import {
  readBillHistory,
  statusFromHistory,
  storedActionRows,
  type BillEvent,
  type BillHistory,
} from "./bill-events";

/**
 * Compare a bill's stored status with its history (readBillHistory), and
 * return the corrected status, or null when the stored one stands.
 *
 * fetch-bills stores every new bill as `introduced` and never changes it, so
 * this is the only thing that moves a bill's status. It works both ways: a
 * status can be behind (the usual case) or wrong. In Dec 2026, 17 bills said
 * they had passed a chamber because an earlier rule read "agreed to" in a
 * tabling or referral vote as passage, and nothing could take that back.
 */
export function reconcileStatus(
  stored: string,
  billType: string,
  { events, complete }: BillHistory,
  opts: {
    /** False when Congress has acted since we last read the log, so what's
     *  missing from it proves nothing. */
    upToDate?: boolean;
  } = {},
): string | null {
  const derived = statusFromHistory(billType, events);
  if (derived === stored) return null;

  // A law stays a law, whatever a short log fails to mention. How it became
  // one can be corrected: every law used to be stored as signed, including the
  // three of this Congress the President vetoed or left unsigned.
  if (stored.startsWith("enacted_")) {
    return derived.startsWith("enacted_") ? derived : null;
  }

  // Whether a committee has reported a bill shows on its timeline but was
  // never tracked in the stored status, so it's no reason to change it.
  if (progress(stored) === 0 && progress(derived) === 0) return null;

  if (progress(derived) > progress(stored)) return derived;

  // From here on the log says less than the stored status does. An out-of-date
  // log would. So would one cut short, but only by showing nothing at all: the
  // newest actions come first, so whatever it does show is what happened last.
  if (opts.upToDate === false) return null;
  if (!complete && progress(derived) === 0) return null;

  // Older rows carry defeats and vetoes GovTrack recorded, some worded in ways
  // this doesn't recognise. Overrule one only when the log shows that defeat,
  // and so also what came after it.
  if (isDefeat(stored) && !events.some((e) => showsDefeat(stored, e)))
    return null;

  return derived;
}

/**
 * Check a bill's stored status against its stored actions. The bill page does
 * this on every view, so it's right even while the stored status isn't.
 */
export function checkStoredStatus(
  bill: {
    billType: string;
    currentStatus: string;
    latestActionDate: Date | null;
  },
  actions: readonly {
    actionDate: Date;
    text: string;
    actionType: string | null;
    chamber: string | null;
  }[],
): {
  history: BillHistory;
  /** The status it should have, or null when the stored one stands. */
  corrected: string | null;
  /** The day of the newest action stored. */
  lastRead: Date | null;
} {
  const history = readBillHistory(bill.billType, storedActionRows(actions));
  let lastRead: Date | null = null;
  for (const { actionDate } of actions) {
    if (!lastRead || actionDate > lastRead) lastRead = actionDate;
  }
  return {
    history,
    lastRead,
    corrected: reconcileStatus(bill.currentStatus, bill.billType, history, {
      upToDate:
        !bill.latestActionDate ||
        (lastRead !== null && lastRead >= bill.latestActionDate),
    }),
  };
}

/** How far along the route a status is, for telling a step forward from a step
 *  back. Being blocked or voted down counts as reaching that stage. */
function progress(status: string): number {
  if (status.startsWith("enacted_")) return 6;
  if (status.startsWith("vetoed_") || status === "prov_kill_veto") return 5;
  if (
    status === "passed_bill" ||
    status === "passed_concurrentres" ||
    status === "passed_simpleres"
  ) {
    return 4;
  }
  if (
    status.startsWith("pass_back_") ||
    status.startsWith("fail_second_") ||
    status.startsWith("conference_") ||
    status === "prov_kill_pingpongfail"
  ) {
    return 3;
  }
  if (
    status.startsWith("pass_over_") ||
    status === "prov_kill_cloturefailed" ||
    status === "prov_kill_suspensionfailed"
  ) {
    return 2;
  }
  if (status.startsWith("fail_originating_")) return 1;
  return 0;
}

/** Voted down, blocked or vetoed. */
export function isDefeat(status: string): boolean {
  return (
    status.startsWith("prov_kill_") ||
    status.startsWith("fail_") ||
    status.startsWith("vetoed_")
  );
}

/** Whether this event is the defeat that a status describes. */
export function showsDefeat(defeat: string, e: BillEvent): boolean {
  if (defeat === "prov_kill_cloturefailed") {
    return e.kind === "failed" && e.how === "cloture";
  }
  if (defeat === "prov_kill_suspensionfailed") {
    return e.kind === "failed" && e.how === "suspension";
  }
  if (defeat === "prov_kill_pingpongfail") return e.kind === "rejected";
  if (defeat === "prov_kill_veto") return e.kind === "vetoed" && !e.pocket;
  if (defeat === "vetoed_pocket") return e.kind === "vetoed" && e.pocket;
  if (defeat.startsWith("vetoed_override_fail_")) {
    return e.kind === "override" && !e.succeeded;
  }
  // fail_originating_house, fail_second_senate and so on
  return (
    e.kind === "failed" &&
    (e.how === "vote" || e.how === "tabled" || e.how === "postponed") &&
    defeat.endsWith(e.chamber.toLowerCase())
  );
}
