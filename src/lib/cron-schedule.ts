/**
 * The ingest schedule: which /api/cron/* job runs how often.
 *
 * Supabase pg_cron calls /api/cron/tick every TICK_INTERVAL_MINUTES
 * (scripts/setup-cron-tick.sql), and the tick runs every job that is due, all
 * inside that one request. This replaced GitHub Actions schedules, which
 * GitHub ran less and less (about a quarter of the triggers in Oct 2026, about
 * one run per endpoint per day by Dec 1 2026), so a bill could sit on a stale
 * status for most of a day after a House vote.
 *
 * Why one request for everything: Cloud Run's request-based billing charges
 * for the time an instance has at least one request in flight, so jobs that
 * run side by side in one tick cost about as much as the longest of them. The
 * site has to stay inside Cloud Run's free tier (the billing kill switch stops
 * serving once the month's cost passes $1), so most jobs share the
 * top-of-the-hour slot.
 *
 * Slots are aligned to the Unix epoch, which began on a Thursday at 00:00
 * UTC. A job with everyMinutes 60 runs at the top of each hour, 180 at 00:00,
 * 03:00, … UTC, and offsetMinutes shifts it later within its period.
 *
 * This module is pure (no DB, no Next) so it can be unit tested; the tick
 * engine is src/lib/cron-tick.ts.
 */

export const TICK_INTERVAL_MINUTES = 5;

/** The CronJob row the tick stamps as its own heartbeat. Not a job name. */
export const TICK_ROW = "tick";

export interface CronJobSpec {
  /** The /api/cron/<name> route the tick calls in-process. */
  name: string;
  everyMinutes: number;
  /** Minutes after each epoch-aligned period start. Defaults to 0. */
  offsetMinutes?: number;
  /** Jobs that must finish first when they run in the same tick. Each must
   *  appear earlier in CRON_JOBS. A job that isn't due this tick doesn't hold
   *  anything up. */
  after?: string[];
  /** Query string passed to the route, e.g. a smaller batch than its default. */
  search?: Record<string, string>;
}

/**
 * The schedule. Order matters only for `after`: dependencies come first.
 *
 * The status chain runs in order inside the hourly tick, so a roll call
 * fetch-votes links at :00 is reflected in the bill's status
 * (backfill-bill-actions' priority pass), then its tier (compute-momentum
 * recomputes status-changed bills first), then checked by ingest-health, all
 * in the same request. fetch-bills stays every 3h: each run re-reads 48h of
 * Congress.gov's change feed, so running it hourly would triple its writes to
 * the database, which count against Cloud Run's 1 GB free egress.
 */
export const CRON_JOBS: readonly CronJobSpec[] = [
  { name: "fetch-votes", everyMinutes: 60 },
  { name: "backfill-bill-actions", everyMinutes: 60, after: ["fetch-votes"] },
  {
    name: "compute-momentum",
    everyMinutes: 60,
    after: ["backfill-bill-actions"],
    // 300 a run is 7,200 bills a day: status-changed bills (momentumComputedAt
    // cleared) come first, and the rest rotate through the stale pool. That's
    // more than GitHub's ~2–4 runs of 600 a day delivered, at half the writes
    // the nominal 600-an-hour schedule would have made.
    search: { limit: "300" },
  },
  { name: "fetch-bills", everyMinutes: 180 },
  // Titles, sponsors and CRS summaries change slowly, and this was the tick's
  // longest job: every 2h, with no deadline, it put the month on pace for ~109k
  // busy seconds against CRON_BUSY_BUDGET_SECONDS' 72k (Dec 2026).
  { name: "refresh-bill-metadata", everyMinutes: 240 },
  { name: "backfill-bill-text", everyMinutes: 120 },
  { name: "backfill-cosponsors", everyMinutes: 180 },
  // 02:00, 08:00, … UTC: always beside backfill-bill-text, which takes longer
  // unless bills are missing, so it adds little Cloud Run time, and never beside
  // fetch-bills, whose new bills it would otherwise go and fetch as well.
  { name: "backfill-missing-bills", everyMinutes: 360, offsetMinutes: 120 },
  { name: "evaluate-budget", everyMinutes: 60 },
  // The header's "Is Congress in session?" widget; resolve.ts treats data
  // older than 90 minutes as stale.
  { name: "compute-congress-status", everyMinutes: 30 },
  // 03:00 UTC daily.
  { name: "cleanup-expired-cache", everyMinutes: 1440, offsetMinutes: 180 },
  // As often as fetch-votes, which seats anybody new who has voted: the member
  // they replaced leaves with this. Most runs find nothing to write.
  { name: "fetch-representatives", everyMinutes: 60 },
  // Last, after the status chain, so it judges this hour's work, not last
  // hour's.
  { name: "ingest-health", everyMinutes: 60, after: ["compute-momentum"] },
];

const MS_PER_MINUTE = 60_000;

/** The start of the most recent slot at or before `now`. */
export function currentSlot(now: Date, spec: CronJobSpec): Date {
  const every = spec.everyMinutes * MS_PER_MINUTE;
  const offset = (spec.offsetMinutes ?? 0) * MS_PER_MINUTE;
  return new Date(
    Math.floor((now.getTime() - offset) / every) * every + offset,
  );
}

/** The fields of a CronJob row that decide whether a job is due. */
export interface CronJobClaimState {
  name: string;
  lastSlotAt: Date | null;
  leaseUntil: Date | null;
}

export interface DueJob {
  spec: CronJobSpec;
  slot: Date;
}

/**
 * The jobs to claim at `now`: those whose current slot is newer than the last
 * one they ran for and that no earlier run still holds. A job with no row has
 * never run, so it's due straight away.
 */
export function dueJobs(
  now: Date,
  specs: readonly CronJobSpec[],
  states: readonly CronJobClaimState[],
): DueJob[] {
  const byName = new Map(states.map((s) => [s.name, s]));
  const due: DueJob[] = [];
  for (const spec of specs) {
    const slot = currentSlot(now, spec);
    const state = byName.get(spec.name);
    if (state?.lastSlotAt && state.lastSlotAt.getTime() >= slot.getTime()) {
      continue;
    }
    if (state?.leaseUntil && state.leaseUntil.getTime() > now.getTime()) {
      continue;
    }
    due.push({ spec, slot });
  }
  return due;
}

/** Start of the UTC calendar month containing `now`, for periodBusySeconds. */
export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}
