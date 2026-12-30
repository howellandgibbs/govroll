import type { VoteChamber } from "@/lib/official-votes";
import { voteCastAt } from "@/lib/vote-time";

/**
 * Ingest health evaluation — the detector for the failure modes the per-request
 * cron alerts can't see.
 *
 * The Congress.gov crons stop cleanly on a 429 and resume next run, so a
 * *transient* quota blip is a non-event (and no longer pages). But two real
 * problems hide behind those green runs:
 *
 *   1. SUSTAINED quota exhaustion / a cron that stopped running — the pipeline
 *      silently falls behind. Caught here as a stale cursor: every cursor-based
 *      cron walks its window to `now()` and stamps `updatedAt` on every run
 *      regardless of whether Congress produced anything, so a cursor that hasn't
 *      moved in hours means the cron itself is stuck — not that the Capitol is
 *      quiet. (This is why we key on cursor `updatedAt`, not on data age, which
 *      would false-positive every weekend.)
 *
 *   2. SILENT zero-progress — a cron running green while writing nothing (the
 *      #139 class: refresh-metadata "succeeded" for weeks, stamped nothing).
 *      Caught here as a backfill whose newest progress timestamp has gone stale
 *      while it still has bills queued.
 *
 *   3. A vote source that answers but has STOPPED PUBLISHING — fetch-votes
 *      walks each day, finds no roll calls, and advances its cursor exactly as
 *      it does through a recess, so neither check above can see it. While
 *      senate.gov refuses server-side clients, the Senate's votes come from
 *      Voteview, a mirror that publishes overnight. The House's are found by
 *      trying the next number: if the Clerk's new files stop appearing, the
 *      House just seems not to vote.
 *      Caught here against an independent record of the votes — Congress.gov's
 *      own actions, which name each roll call ("Record Vote Number: 253",
 *      "Roll no. 456") — as a roll call Congress.gov recorded that
 *      RepresentativeVote still lacks a day or more later. Only votes that
 *      actually happened are checked, so a weekend or a recess (no votes)
 *      can't trip it.
 *
 *   4. The scheduler itself: the 5-minute /api/cron/tick stopping (pg_cron,
 *      pg_net or the site down), or a job that keeps failing or timing out
 *      inside it. Caught from the CronJob table the tick writes. A tick can't
 *      notice its own absence, so GitHub still runs this check on its own
 *      (unreliable) schedule as the outside backstop.
 *
 *   5. The site showing the wrong thing even though every job ran: a bill
 *      whose chamber voted on it a day ago still shows an earlier status.
 *      That's the outcome the whole pipeline exists for,
 *      checked directly instead of inferred from cursors (the H.R. 185 miss on
 *      Dec 1 2026: passed the House 419–4, shown as DEAD for 16 hours). Most
 *      bills move without a recorded vote, by voice vote, unanimous consent or
 *      the President's signature, so a bill whose latest action we still
 *      haven't read counts too (77 bills behind on Dec 15 2026, the signed
 *      funding bill among them, while this check said healthy). Or a bill that
 *      has moved still shows the title, summary and text we read before it
 *      did, which after a rewrite can be another bill's (H.R. 185 again, ten
 *      days later).
 *
 *   6. A bill that isn't on the site at all. Every check above starts from the
 *      bills we have, so none of them saw that 748 of the 119th Congress's were
 *      missing (Dec 2026). backfill-missing-bills compares our numbers with
 *      Congress.gov's lists; this checks that it has lately found none missing.
 *
 * This module is pure so it can be unit-tested without a DB; the route gathers
 * the signals and does the alerting.
 */

/** Hours a cursor's `updatedAt` may lag `now()` before we treat the cron as
 *  stuck. Sized in Oct 2026 for GitHub's real cadence (it ran each cron about
 *  every 5h, with gaps up to 8.8h); the 5-minute tick now runs them on
 *  schedule, so 12h is several missed runs plus a transient quota stop or
 *  two, never a single late one. A run that fails outright alerts on its own. */
export const CURSOR_STALE_HOURS: Record<string, number> = {
  // Scheduled every 3h.
  "fetch-bills": 12,
  // Scheduled hourly, with one cursor per chamber, so an outage at one
  // chamber's source pages for that chamber alone.
  "fetch-votes-house": 12,
  "fetch-votes-senate": 12,
};

/** Hours a rotating backfill's newest progress stamp may lag before we treat
 *  it as silently stalled (running but not advancing). refresh-bill-metadata
 *  runs every 4h, so this is six runs in a row that refreshed nothing. Fewer
 *  would page on a Congress.gov outage: for most of Dec 5–7 2026 a run got
 *  one or two bills through in its first 90s, or none. */
export const BACKFILL_STALE_HOURS = 24;

export interface CursorSignal {
  key: string;
  /** `IngestCursor.updatedAt`, or null when the row is absent (never ran). */
  updatedAt: Date | null;
  maxStaleHours: number;
}

export interface BackfillSignal {
  name: string;
  /** How many bills the cron would still process. Zero means caught up — a
   *  stale stamp on an empty queue is not a stall, so we don't alarm on it. */
  backlog: number;
  /** Newest "we touched a bill" timestamp for this pipeline (e.g.
   *  max(lastMetadataRefreshAt)), or null when it has never run. */
  lastProgressAt: Date | null;
  maxStaleHours: number;
}

export interface IngestHealthInput {
  now: Date;
  cursors: CursorSignal[];
  backfills: BackfillSignal[];
}

export interface HealthBreach {
  pipeline: string;
  detail: string;
}

const MS_PER_HOUR = 3_600_000;

/**
 * Returns one breach per stuck pipeline (empty array = healthy). Pure: all
 * inputs are passed in, including `now`, so it's deterministic to test.
 */
export function evaluateIngestHealth(input: IngestHealthInput): HealthBreach[] {
  const breaches: HealthBreach[] = [];
  const hoursSince = (d: Date) =>
    (input.now.getTime() - d.getTime()) / MS_PER_HOUR;

  for (const c of input.cursors) {
    if (!c.updatedAt) {
      breaches.push({
        pipeline: c.key,
        detail: "no IngestCursor row — the cron has never completed a run",
      });
      continue;
    }
    const age = hoursSince(c.updatedAt);
    if (age > c.maxStaleHours) {
      breaches.push({
        pipeline: c.key,
        detail: `cursor hasn't advanced in ${age.toFixed(1)}h (limit ${c.maxStaleHours}h) — cron stalled, sustained-quota-blocked, or failing`,
      });
    }
  }

  for (const b of input.backfills) {
    // An untouched but empty queue is "caught up," not "stalled" — don't alarm.
    if (b.backlog <= 0) continue;
    if (!b.lastProgressAt) {
      breaches.push({
        pipeline: b.name,
        detail: `${b.backlog} bills queued but the pipeline has never recorded progress`,
      });
      continue;
    }
    const age = hoursSince(b.lastProgressAt);
    if (age > b.maxStaleHours) {
      breaches.push({
        pipeline: b.name,
        detail: `${b.backlog} bills queued but nothing processed in ${age.toFixed(1)}h (limit ${b.maxStaleHours}h) — running but not advancing`,
      });
    }
  }

  return breaches;
}

/** Hours past the end of a roll call's day that RepresentativeVote may still
 *  lack it. Counted from the day's end because Congress.gov dates an action
 *  but doesn't time it.
 *
 *  The Clerk posts a House vote within minutes: on Dec 21 2026 the hourly run
 *  had the last one 20 minutes after it.
 *
 *  For the Senate, Voteview publishes overnight (Sep 30's votes were in its
 *  files by 07:00 UTC Oct 1) and every fetch-votes run re-reads the last two
 *  days, so a healthy pipeline has the vote by the next midday — even with
 *  GitHub running only a quarter to a third of the hourly schedule, as it
 *  did in Oct 2026 (4–5h gaps). 36h rides out a whole missed night on top. */
export const ROLL_CALL_GRACE_HOURS = { house: 24, senate: 36 };

/** How far back roll calls are checked. A vote missing for longer is a
 *  backfill job (fetch-votes ?since=), not a live stall — and without the
 *  bound, one old gap would page through every recess after it. */
export const ROLL_CALL_LOOKBACK_DAYS = 7;

/** Days either side of Congress.gov's action date that a stored roll call
 *  may fall and still match. Vote numbers restart every session, so a
 *  same-numbered vote from another year must not count. */
export const ROLL_CALL_MATCH_DAYS = 3;

/** An action Congress.gov published on one of our bills: its latest action
 *  (kept current by fetch-bills) or a row of its action history
 *  (backfill-bill-actions). Only roll calls are read from it. */
export interface CongressActionSignal {
  billId: string;
  /** Congress.gov's actionDate — a calendar day, stored at UTC midnight. */
  actionDate: Date;
  text: string;
}

/** A roll call RepresentativeVote holds. */
export interface StoredRollCallSignal {
  chamber: string;
  rollCallNumber: number;
  votedAt: Date;
}

export interface RollCallInput {
  now: Date;
  actions: CongressActionSignal[];
  stored: StoredRollCallSignal[];
}

const MS_PER_DAY = 24 * MS_PER_HOUR;

/** Missing roll calls named in the breach before the rest become "+N more". */
const MAX_LISTED = 5;

/**
 * How Congress.gov writes a roll call. The House: "…by the Yeas and Nays:
 * 220 - 210 (Roll no. 456)." All 1,127 such actions on the 119th's bills carry
 * the day and the bill the Clerk has for that vote. The Senate: "…by Yea-Nay
 * Vote. 53 - 46. Record Vote Number: 253.", the shape of every such action
 * we've stored since 2023. The older "Record Vote No. 38" now only turns up in
 * motions to reconsider, citing a vote taken anywhere up to weeks before the
 * motion's date, so it isn't read.
 */
const ROLL_CALL_TEXT = {
  house: /\(Roll no\. (\d+)\)/i,
  senate: /Yea-Nay Vote\.\s*\d+\s*-\s*\d+\.\s*Record Vote Number:\s*(\d+)/,
};

/** The number of the roll call in `chamber` that an action records, or null. */
export function rollCallNumberIn(
  text: string,
  chamber: VoteChamber,
): number | null {
  const m = text.match(ROLL_CALL_TEXT[chamber]);
  return m ? Number(m[1]) : null;
}

/**
 * One breach when Congress.gov has recorded a roll call of `chamber` on one of
 * our bills that RepresentativeVote still lacks ROLL_CALL_GRACE_HOURS after the
 * vote's day ended (empty array = healthy). Pure, like evaluateIngestHealth.
 *
 * Only some roll calls are visible this way — those still a bill's latest
 * action, or in an action history backfill-bill-actions has re-fetched — but
 * a stalled source misses every vote, so a stall across a voting week shows.
 */
export function evaluateRollCalls(
  chamber: VoteChamber,
  input: RollCallInput,
): HealthBreach[] {
  const now = input.now.getTime();
  const oldest = now - ROLL_CALL_LOOKBACK_DAYS * MS_PER_DAY;
  const graceHours = ROLL_CALL_GRACE_HOURS[chamber];
  // Keyed by vote: a bill's latest action and its history can name the same one.
  const missing = new Map<
    string,
    { rollCallNumber: number; day: Date; billId: string }
  >();

  for (const a of input.actions) {
    const rollCallNumber = rollCallNumberIn(a.text, chamber);
    if (rollCallNumber === null) continue;
    const day = a.actionDate.getTime();
    if (day < oldest) continue;
    const dueAt = day + MS_PER_DAY + graceHours * MS_PER_HOUR;
    if (now <= dueAt) continue;
    const stored = input.stored.some(
      (s) =>
        s.chamber === chamber &&
        s.rollCallNumber === rollCallNumber &&
        Math.abs(s.votedAt.getTime() - day) <=
          ROLL_CALL_MATCH_DAYS * MS_PER_DAY,
    );
    if (!stored) {
      missing.set(`${rollCallNumber}@${day}`, {
        rollCallNumber,
        day: a.actionDate,
        billId: a.billId,
      });
    }
  }

  if (missing.size === 0) return [];
  const list = [...missing.values()].sort(
    (x, y) =>
      x.day.getTime() - y.day.getTime() || x.rollCallNumber - y.rollCallNumber,
  );
  const named = list
    .slice(0, MAX_LISTED)
    .map(
      (m) =>
        `#${m.rollCallNumber} on ${m.day.toISOString().slice(0, 10)} (${m.billId})`,
    );
  if (list.length > MAX_LISTED) named.push(`+${list.length - MAX_LISTED} more`);
  const name = chamber === "house" ? "House" : "Senate";
  return [
    {
      pipeline: `fetch-votes-${chamber}`,
      detail: `${list.length} ${name} roll call${list.length === 1 ? "" : "s"} Congress.gov recorded still not stored ${graceHours}h after the day ${list.length === 1 ? "it was" : "they were"} cast: ${named.join(", ")} — the ${name} vote source stopped publishing, or fetch-votes can't read it`,
    },
  ];
}

// ---------------------------------------------------------------------------
// The scheduler: the 5-minute tick and the jobs it runs (CronJob table).
// ---------------------------------------------------------------------------

/** Minutes without a tick before the scheduler counts as down. It runs every
 *  5 minutes. Inside a tick this check is always fresh, so in practice it
 *  fires from GitHub's own ingest-health run, the outside backstop. */
export const TICK_STALE_MINUTES = 30;

/**
 * One breach when the tick hasn't started in TICK_STALE_MINUTES, or has never
 * run (`lastTickAt` null: no "tick" CronJob row, so pg_cron was never set up
 * or has never reached the site).
 */
export function evaluateScheduler(
  now: Date,
  lastTickAt: Date | null,
): HealthBreach[] {
  if (!lastTickAt) {
    return [
      {
        pipeline: "cron-tick",
        detail:
          "the /api/cron/tick dispatcher has never run, so no scheduled job is running — set up pg_cron (scripts/setup-cron-tick.sql)",
      },
    ];
  }
  const minutes = (now.getTime() - lastTickAt.getTime()) / 60_000;
  if (minutes <= TICK_STALE_MINUTES) return [];
  return [
    {
      pipeline: "cron-tick",
      detail: `the 5-minute /api/cron/tick hasn't run in ${formatHours(minutes / 60)} (limit ${TICK_STALE_MINUTES}m), so no scheduled job is running — check pg_cron (cron.job_run_details) and pg_net (net._http_response) on Supabase, and that the site is serving`,
    },
  ];
}

/** A scheduled job's CronJob row, joined with its schedule. */
export interface CronJobSignal {
  name: string;
  everyMinutes: number;
  lastStartedAt: Date | null;
  lastSuccessAt: Date | null;
  lastStatus: string | null;
  consecutiveFailures: number;
  lastResponse: string | null;
}

/** A job breaches after this many of its own periods without a success… */
export const JOB_STALE_PERIODS = 4;
/** …and never sooner than this, so one or two failed hourly runs (a
 *  Congress.gov blip) don't page. Failures already email from the route. */
export const JOB_STALE_MIN_HOURS = 6;

export function jobStaleLimitHours(everyMinutes: number): number {
  return Math.max(JOB_STALE_MIN_HOURS, (JOB_STALE_PERIODS * everyMinutes) / 60);
}

/**
 * One breach per job that hasn't succeeded within jobStaleLimitHours. This
 * catches what the routes' own error emails can't: runs that time out, a job
 * the tick never gets to (its lease stuck), a handler missing from the map.
 * A job with no runs yet is skipped; the scheduler check covers a dead tick.
 */
export function evaluateCronJobs(
  now: Date,
  jobs: readonly CronJobSignal[],
): HealthBreach[] {
  const breaches: HealthBreach[] = [];
  for (const j of jobs) {
    if (!j.lastStartedAt) continue;
    const limit = jobStaleLimitHours(j.everyMinutes);
    const last = j.lastStatus
      ? `; last run ${j.lastStatus}${j.lastResponse ? `: ${oneLine(j.lastResponse, 160)}` : ""}`
      : "";
    if (j.lastSuccessAt) {
      const age = (now.getTime() - j.lastSuccessAt.getTime()) / MS_PER_HOUR;
      if (age > limit) {
        breaches.push({
          pipeline: `${j.name} job`,
          detail: `no successful run in ${formatHours(age)} (limit ${limit}h)${last}`,
        });
      }
    } else if (j.consecutiveFailures >= JOB_STALE_PERIODS) {
      breaches.push({
        pipeline: `${j.name} job`,
        detail: `has never succeeded (${j.consecutiveFailures} failed runs)${last}`,
      });
    }
  }
  return breaches;
}

/** The cron fleet's monthly budget of busy seconds: 40% of the 180,000
 *  vCPU-seconds Cloud Run gives free each month (1 vCPU per instance, and the
 *  free tier is shared by every project on the billing account). The billing
 *  kill switch stops the whole site once the month passes $1, so a schedule change
 *  that drifts toward the free tier must page long before it gets there. */
export const CRON_BUSY_BUDGET_SECONDS = 72_000;

/**
 * One breach when the tick's busy seconds so far this month project past
 * CRON_BUSY_BUDGET_SECONDS by month end. Waits a day into the month so one
 * long catch-up tick can't dominate the projection.
 */
export function evaluateCronBudget(
  now: Date,
  periodStart: Date | null,
  busySeconds: number,
): HealthBreach[] {
  if (!periodStart) return [];
  const monthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  if (periodStart.getTime() !== monthStartMs) return [];
  const elapsedDays = (now.getTime() - monthStartMs) / MS_PER_DAY;
  if (elapsedDays < 1) return [];
  const monthDays =
    (Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - monthStartMs) /
    MS_PER_DAY;
  const projected = (busySeconds / elapsedDays) * monthDays;
  if (projected <= CRON_BUSY_BUDGET_SECONDS) return [];
  return [
    {
      pipeline: "cron-budget",
      detail: `scheduled jobs have kept Cloud Run busy ${Math.round(busySeconds)}s this month, on pace for ${Math.round(projected)}s against a ${CRON_BUSY_BUDGET_SECONDS}s budget (the free tier is 180,000s and the billing kill switch stops the site past it) — slow the schedule in src/lib/cron-schedule.ts`,
    },
  ];
}

// ---------------------------------------------------------------------------
// The outcome: bill status after a passing vote.
// ---------------------------------------------------------------------------

/** Statuses a passing passage vote should move a bill past. */
export const PRE_PASSAGE_STATUSES = [
  "introduced",
  "reported",
  "pass_over_house",
  "pass_over_senate",
  "passed_house",
  "passed_senate",
] as const;

/** RepresentativeVote categories that decide a bill's passage. */
export const PASSAGE_VOTE_CATEGORIES = [
  "passage",
  "passage_suspension",
  "veto_override",
] as const;

/** Hours after a passing vote that the bill may still show an earlier
 *  status. The tick heals it within the hour once Congress.gov lists the
 *  action, usually the next morning: the votes of Dec 2026 took 10 to 19
 *  hours, and at 12 this paged 22 times in four days for bills that were
 *  about to catch up. */
export const STATUS_LAG_HOURS = 24;

/** Votes older than this aren't checked: a gap that old is a backfill job,
 *  and without the bound one anomaly would page forever. */
export const STATUS_LAG_LOOKBACK_DAYS = 14;

/** One roll call on a bill's passage that its status may not reflect, with its
 *  tally: either the actions we've stored don't mention it, or the status is
 *  in PRE_PASSAGE_STATUSES and older than the vote. */
export interface PassageVoteSignal {
  billId: string;
  currentStatus: string;
  lastActionRefreshAt: Date | null;
  chamber: string | null;
  rollCallNumber: number | null;
  category: string;
  /** RepresentativeVote.votedAt as stored: Eastern time in UTC fields. */
  votedAt: Date;
  yea: number;
  nay: number;
  /** The bill's stored actions don't mention this vote, so whatever it did to
   *  the bill isn't on its page. */
  unread: boolean;
}

/**
 * Whether a roll call carried, from its tally: a simple majority for passage,
 * two-thirds of those voting for suspension and veto overrides. A tie counts
 * as failed (a Vice President's tie-break isn't in the tally), so it can only
 * miss a breach, never invent one.
 */
export function rollCallPassed(
  category: string,
  yea: number,
  nay: number,
): boolean {
  if (yea + nay === 0) return false;
  if (category === "passage") return yea > nay;
  return yea * 3 >= (yea + nay) * 2;
}

/**
 * One breach listing the bills with a recorded vote on passage more than
 * STATUS_LAG_HOURS ago (within the lookback) that their status doesn't show.
 *
 * A vote we haven't read counts however it went: a defeat changes the status
 * too. One we have read counts only if it passed and the status is still an
 * earlier one, which means reconcileStatus didn't understand the action.
 */
export function evaluateBillStatusLag(
  now: Date,
  votes: readonly PassageVoteSignal[],
): HealthBreach[] {
  const oldest = now.getTime() - STATUS_LAG_LOOKBACK_DAYS * MS_PER_DAY;
  const dueBy = now.getTime() - STATUS_LAG_HOURS * MS_PER_HOUR;
  const latestByBill = new Map<string, PassageVoteSignal & { castAt: Date }>();
  for (const v of votes) {
    const castAt = voteCastAt(v.votedAt);
    const t = castAt.getTime();
    if (t < oldest || t > dueBy) continue;
    if (!v.unread && !rollCallPassed(v.category, v.yea, v.nay)) continue;
    const seen = latestByBill.get(v.billId);
    if (!seen || seen.castAt.getTime() < t)
      latestByBill.set(v.billId, { ...v, castAt });
  }
  if (latestByBill.size === 0) return [];

  const list = [...latestByBill.values()].sort(
    (a, b) => a.castAt.getTime() - b.castAt.getTime(),
  );
  const hoursAgo = (d: Date) => (now.getTime() - d.getTime()) / MS_PER_HOUR;
  const named = list.slice(0, MAX_LISTED).map((v) => {
    const chamber = v.chamber
      ? v.chamber[0].toUpperCase() + v.chamber.slice(1)
      : "A chamber";
    const roll = v.rollCallNumber != null ? ` roll ${v.rollCallNumber},` : "";
    const refreshed = v.lastActionRefreshAt
      ? `actions last refreshed ${formatHours(hoursAgo(v.lastActionRefreshAt))} ago`
      : "actions never refreshed";
    return `${v.billId} (${chamber}${roll} ${v.yea}–${v.nay}, ${formatHours(hoursAgo(v.castAt))} ago; status still "${v.currentStatus}", ${refreshed})`;
  });
  if (list.length > MAX_LISTED) named.push(`+${list.length - MAX_LISTED} more`);
  const n = list.length;
  return [
    {
      pipeline: "bill-status",
      detail: `${n} bill${n === 1 ? "" : "s"} still show${n === 1 ? "s" : ""} an earlier status more than ${STATUS_LAG_HOURS}h after a vote on passage: ${named.join(", ")} — backfill-bill-actions isn't reaching ${n === 1 ? "it" : "them"}, Congress.gov hasn't listed the action yet, or reconcileStatus can't read it`,
    },
  ];
}

// ---------------------------------------------------------------------------
// The outcome: bill status after Congress acts without a recorded vote.
// ---------------------------------------------------------------------------

/** Hours after Congress.gov posts a bill's latest action that we may still not
 *  have read it. backfill-bill-actions puts these ahead of its routine
 *  refresh, up to ten an hour, so a day is many runs. */
export const UNREAD_ACTION_LAG_HOURS = 24;

/** Actions older than this aren't checked; same reason as
 *  STATUS_LAG_LOOKBACK_DAYS. */
export const UNREAD_ACTION_LOOKBACK_DAYS = 14;

/** Congress.gov may post an action days after the day it's dated. Its update
 *  date says when, but later changes move that too, so it only counts for this
 *  long: a bill that changes daily can't put the check off for good. */
const MAX_POSTING_DELAY_DAYS = 3;

/** A bill past introduction (or that should be) whose latest action isn't in
 *  the history we've stored, so its status may predate it. */
export interface UnreadActionSignal {
  billId: string;
  currentStatus: string;
  latestActionText: string;
  /** A UTC day with no time, as is congressUpdatedAt. */
  latestActionDate: Date;
  congressUpdatedAt: Date | null;
  lastActionRefreshAt: Date | null;
}

/** One breach listing the bills whose latest action Congress.gov posted more
 *  than UNREAD_ACTION_LAG_HOURS ago (within the lookback) and we haven't read. */
export function evaluateUnreadActions(
  now: Date,
  bills: readonly UnreadActionSignal[],
): HealthBreach[] {
  const oldest = now.getTime() - UNREAD_ACTION_LOOKBACK_DAYS * MS_PER_DAY;
  const dueBy = now.getTime() - UNREAD_ACTION_LAG_HOURS * MS_PER_HOUR;
  const late = bills
    .filter((b) => {
      const actedOn = b.latestActionDate.getTime();
      if (actedOn < oldest) return false;
      const postedOn = Math.min(
        Math.max(actedOn, b.congressUpdatedAt?.getTime() ?? 0),
        actedOn + MAX_POSTING_DELAY_DAYS * MS_PER_DAY,
      );
      // Both are whole days, so count from the end of the day.
      return postedOn + MS_PER_DAY <= dueBy;
    })
    .sort(
      (a, b) => a.latestActionDate.getTime() - b.latestActionDate.getTime(),
    );
  if (late.length === 0) return [];

  const day = (d: Date) => d.toISOString().slice(0, 10);
  const named = late
    .slice(0, MAX_LISTED)
    .map(
      (b) =>
        `${b.billId} ("${b.currentStatus}", but on ${day(b.latestActionDate)}: "${oneLine(b.latestActionText, 80)}"; actions last refreshed ${b.lastActionRefreshAt ? day(b.lastActionRefreshAt) : "never"})`,
    );
  if (late.length > MAX_LISTED) named.push(`+${late.length - MAX_LISTED} more`);
  const one = late.length === 1;
  return [
    {
      pipeline: "bill-actions",
      detail: `${late.length} bill${one ? "" : "s"} may show an old status: we haven't read ${one ? "its" : "their"} latest action, posted over ${UNREAD_ACTION_LAG_HOURS}h ago: ${named.join(", ")} — backfill-bill-actions isn't reaching ${one ? "it" : "them"}, or Congress.gov keeps failing for ${one ? "it" : "them"}`,
    },
  ];
}

// ---------------------------------------------------------------------------
// The outcome: bill content after a status change.
// ---------------------------------------------------------------------------

/** Hours after we learn a bill's new status that its title, summary and text
 *  may still be the ones we read before. Congress.gov can take a day or two to
 *  post them, and backfill-bill-text runs every 2h. */
export const CONTENT_LAG_HOURS = 72;

/** Status changes older than this aren't checked; same reason as
 *  STATUS_LAG_LOOKBACK_DAYS. */
export const CONTENT_LAG_LOOKBACK_DAYS = 14;

/** A bill past introduction, with when its status last changed and when we
 *  last read it. */
export interface BillContentSignal {
  billId: string;
  currentStatus: string;
  currentStatusDate: Date;
  /** Last time we read its actions, which is what sets its status. */
  lastActionRefreshAt: Date | null;
  /** Last time its title, summary and text were all read without an error. */
  contentReadAt: Date | null;
}

/**
 * One breach listing the bills whose status changed (within the lookback) and
 * which we haven't read since, more than CONTENT_LAG_HOURS after we learned of
 * it. Congress may have rewritten the bill in between, so the page may describe
 * a different one.
 *
 * A status is dated the day Congress acted, which can be days before we hear:
 * on Dec 11–15 2026 this paged for three bills whose text was re-read within
 * the hour. Nothing records when we wrote the status, so this counts from the
 * last time we read the bill's actions, if that's later. That can only be the
 * moment we learned or a later look, so it may page late but never early.
 *
 * `recheckedAt` is when lib/recheck-bill-statuses last ran. It changes a status
 * without reading anything, so it counts as a moment we may have learned.
 */
export function evaluateBillContentLag(
  now: Date,
  bills: readonly BillContentSignal[],
  recheckedAt: Date | null = null,
): HealthBreach[] {
  const oldest = now.getTime() - CONTENT_LAG_LOOKBACK_DAYS * MS_PER_DAY;
  const dueBy = now.getTime() - CONTENT_LAG_HOURS * MS_PER_HOUR;
  const stale = bills
    .filter((b) => {
      const changedAt = b.currentStatusDate.getTime();
      const learnedAt = Math.max(
        changedAt,
        b.lastActionRefreshAt?.getTime() ?? 0,
        recheckedAt?.getTime() ?? 0,
      );
      if (changedAt < oldest || learnedAt > dueBy) return false;
      return b.contentReadAt === null || b.contentReadAt.getTime() < changedAt;
    })
    .sort(
      (a, b) => a.currentStatusDate.getTime() - b.currentStatusDate.getTime(),
    );
  if (stale.length === 0) return [];

  const day = (d: Date) => d.toISOString().slice(0, 10);
  const named = stale
    .slice(0, MAX_LISTED)
    .map(
      (b) =>
        `${b.billId} ("${b.currentStatus}" since ${day(b.currentStatusDate)}, last read ${b.contentReadAt ? day(b.contentReadAt) : "never"})`,
    );
  if (stale.length > MAX_LISTED)
    named.push(`+${stale.length - MAX_LISTED} more`);
  const one = stale.length === 1;
  return [
    {
      pipeline: "bill-content",
      detail: `${stale.length} bill${one ? "" : "s"} may still show the title, summary or text from before ${one ? "its" : "their"} status changed, over ${CONTENT_LAG_HOURS}h after we learned it had: ${named.join(", ")} — backfill-bill-text isn't reaching ${one ? "it" : "them"}, or Congress.gov keeps failing for ${one ? "it" : "them"}`,
    },
  ];
}

// ---------------------------------------------------------------------------
// The outcome: every bill Congress.gov lists is on the site.
// ---------------------------------------------------------------------------

/** Hours that bills may be missing. backfill-missing-bills runs every 6h and
 *  imports what it finds, so this is eight tries. */
export const MISSING_BILLS_LIMIT_HOURS = 48;

/**
 * One breach when it's been longer than that since backfill-missing-bills last
 * found nothing missing. `completeAt` is when it did, or its first run if it
 * never has; null means it hasn't run yet. `lastResponse` is what its latest run
 * answered, which names some of the bills and says what went wrong.
 */
export function evaluateMissingBills(
  now: Date,
  completeAt: Date | null,
  lastResponse: string | null,
): HealthBreach[] {
  if (!completeAt) return [];
  const hours = (now.getTime() - completeAt.getTime()) / MS_PER_HOUR;
  if (hours <= MISSING_BILLS_LIMIT_HOURS) return [];
  return [
    {
      pipeline: "missing-bills",
      detail: `for ${formatHours(hours)} no check has found every bill Congress.gov lists on the site (limit ${MISSING_BILLS_LIMIT_HOURS}h)${lastResponse ? `; backfill-missing-bills last answered ${oneLine(lastResponse, 400)}` : ""}`,
    },
  ];
}

function formatHours(hours: number): string {
  return hours < 1 ? `${Math.round(hours * 60)}m` : `${hours.toFixed(1)}h`;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
