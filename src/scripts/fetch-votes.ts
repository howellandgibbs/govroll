import "dotenv/config";
import axios from "axios";
import {
  legislatorFiles,
  type LegislatorFiles,
} from "../lib/congress-legislators";
import {
  fetchHouseRollCall,
  fetchSenateMemberRoster,
  fetchSenateRollCall,
  fetchSenateVoteMenu,
  sessionYears,
  type ParsedRollCall,
  type ParsedVoter,
  type SenateMenuEntry,
  type VoteChamber,
} from "../lib/official-votes";
import {
  fetchVoteviewSenateMenu,
  fetchVoteviewSenateRollCall,
  type VoteviewMenuEntry,
} from "../lib/voteview";
import { isTransientCongressError } from "../lib/congress-api";
import { easternDay } from "../lib/eastern-day";
import { fetchBillActionsFunction } from "./fetch-bill-actions";
import { fetchSpecificBills } from "./fetch-bills";
import { createMember, memberFields } from "./fetch-representatives";
import { createStandalonePrisma } from "../lib/prisma-standalone";
import type { Prisma } from "../generated/prisma/client";
import dayjs, { type Dayjs } from "dayjs";

const prisma = createStandalonePrisma();

// Resumable-ingest plumbing. Each chamber's cursor records the high-water mark
// of its contiguous day-by-day ingestion so an outage longer than OVERLAP_DAYS
// doesn't silently drop every roll call in the gap (a fixed now-2d lookback
// did exactly that). Mirrors the fetch-bills cursor pattern. The chambers have
// separate sources, so they get separate cursors: with one shared cursor,
// senate.gov refusing us (Oct 2026) stalled the House votes too.
const CURSOR_KEYS: Record<VoteChamber, string> = {
  house: "fetch-votes-house",
  senate: "fetch-votes-senate",
};
// The shared cursor the chambers split from. A chamber with no row of its own
// yet resumes from it, so the first run after the split re-walks the gap.
const LEGACY_CURSOR_KEY = "fetch-votes";
// Re-walk at least this many days on every run so a healthy cursor still
// self-heals a missed cron tick; a roll call that is already stored costs a
// read and no write. It also covers Voteview's overnight publishing lag.
const OVERLAP_DAYS = 2;
// Pause between roll-call file fetches. The Clerk, senate.gov and Voteview
// are free, keyless public sites — a busy day is a few dozen files, so stay
// polite.
const FETCH_SPACING_MS = 100;
// senate.gov lists a vote in its menu before it posts the vote's file,
// usually by hours. A day with a listed-but-unposted vote holds its chamber's
// cursor there (later days are still read and stored) so the first run after
// the file appears picks the vote up, for up to this many days. The
// OVERLAP_DAYS re-walk alone would drop a vote posted more than two days late.
// A day whose votes couldn't all be stored holds it too: the roster file takes
// some hours to list a member just sworn in, and Congress.gov a new bill.
// Past the limit the walk moves on, so a file that never appears can't pin the
// cursor and grow every run's re-walk forever; ingest-health has already paged
// by then (SENATE_VOTE_GRACE_HOURS) if it was a Senate vote on a bill. When
// Congress.gov failed to serve the bill, the walk stops instead: a backfill
// that moved on would never come back for its votes.
const HOLD_INCOMPLETE_DAYS = 7;
// How long it stops there. Congress.gov answers some bills with a 500 every
// time, and one of those mustn't hold up a chamber's votes for good.
const MAX_STOP_HOURS = 24;
// How far a stored row's time can be from the official one and still be the
// same roll call. Voteview gives only the date, and the first load stored the
// votes of 2024 four or five hours late.
const SAME_ROLL_CALL_MS = 2 * 24 * 60 * 60 * 1000;

export interface FetchVotesOptions {
  /**
   * Explicit start date (deep backfill). When set, overrides the cursors and
   * walks forward from here. The per-day cursor advance still applies, so a
   * backfill that exceeds the deadline resumes on the next run.
   */
  since?: Date;
  /**
   * Soft wall-clock budget. The day loop stops once exceeded, leaving each
   * cursor at its last fully-ingested day so the next invocation resumes
   * there instead of being hard-killed mid-write.
   */
  deadlineMs?: number;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Calendar date of a votedAt (ET wall clock stored in UTC fields). */
function votedAtDate(votedAt: Date): string {
  return votedAt.toISOString().slice(0, 10);
}

/** "YYYY-MM-DD" + 1 day, in pure UTC arithmetic (no host-timezone drift). */
function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** One chamber's roll calls for one ET day. */
interface DayVotes {
  rollCalls: ParsedRollCall[];
  /** The deadline cut the day short: keep what was read, redo it next run. */
  partial: boolean;
  /** Votes the source lists for the day but hasn't posted yet. */
  unpublished?: number[];
  /** The error that cut the day short: keep what was read, then stop there. */
  failure?: unknown;
}

/** Reads one chamber's roll calls day by day, keeping its place across days. */
type DayReader = (
  day: string,
  pastDeadline: () => boolean,
) => Promise<DayVotes>;

/** Where the House walk resumes within one session. */
interface HouseWalk {
  next: number;
  /** The session's newest roll call we hold. A backfill starts far before it. */
  newestHeld: number;
  /** A fetched roll call dated after the day being processed. */
  pending: ParsedRollCall | null;
  /** The Clerk hasn't published roll `next` yet — nothing newer exists. */
  exhausted: boolean;
}

/**
 * House — the Clerk has no date index, only sequential roll numbers. The walk
 * starts just past the newest roll call already stored before the start day
 * and reads forward, holding back a roll call dated after the current day
 * until the loop reaches it. The first roll number not yet published ends the
 * House walk for that session.
 *
 * So every walk ends by asking for a vote that hasn't happened, and the Clerk
 * can change how it answers that, as it did on Dec 29 2026. An answer we don't
 * know stops the House, but the votes read before it are still stored.
 */
function houseReader(): DayReader {
  const walks = new Map<number, HouseWalk>();
  return async (day, pastDeadline) => {
    const rollCalls: ParsedRollCall[] = [];
    for (const year of sessionYears(day)) {
      let walk = walks.get(year);
      if (!walk) {
        const newest = await newestStoredHouseRoll(
          year,
          new Date(`${day}T00:00:00Z`),
        );
        walk = {
          next: newest + 1,
          newestHeld: await newestStoredHouseRoll(year, opening(year + 1)),
          pending: null,
          // In the first days of January, a session that is ending has votes on
          // file. With none, the walk began in a year whose earlier votes we
          // don't keep, and reading on from roll 1 would store all of them.
          exhausted: newest === 0 && year < Number(day.slice(0, 4)),
        };
        walks.set(year, walk);
      }
      while (!walk.exhausted) {
        if (pastDeadline()) return { rollCalls, partial: true };
        let rc = walk.pending;
        if (!rc) {
          try {
            rc = await fetchHouseRollCall(year, walk.next, walk.newestHeld);
          } catch (failure) {
            return { rollCalls, partial: false, failure };
          }
          await delay(FETCH_SPACING_MS);
        }
        if (!rc) {
          walk.exhausted = true;
          break;
        }
        if (votedAtDate(rc.votedAt) > day) {
          walk.pending = rc;
          break;
        }
        walk.pending = null;
        walk.next = rc.rollCallNumber + 1;
        rollCalls.push(rc);
      }
    }
    return { rollCalls, partial: false };
  };
}

/**
 * Senate — the session's vote menu lists every vote with its date, so a day's
 * votes are a filter over it (menu fetched once per session).
 *
 * Read from senate.gov while it answers, else from Voteview (voteview.ts).
 * senate.gov's Akamai WAF has refused every server-side client since
 * 2026-10-23, so the first senate.gov request that gets no answer moves the
 * rest of the run to Voteview: a blocked run costs one refused request, not
 * one per vote. An answer that won't parse still fails, so a format change
 * gets noticed rather than papered over. A vote the menu lists before its
 * file is posted is skipped and reported as unpublished (see
 * HOLD_INCOMPLETE_DAYS).
 */
function senateReader(): DayReader {
  let useVoteview = false;
  const menus = new Map<number, SenateMenuEntry[]>();
  const voteviewMenus = new Map<number, VoteviewMenuEntry[]>();
  let roster: Map<string, string> | null = null;

  const fromSenateGov: DayReader = async (day, pastDeadline) => {
    const rollCalls: ParsedRollCall[] = [];
    const unpublished: number[] = [];
    for (const year of sessionYears(day)) {
      let menu = menus.get(year);
      if (!menu) {
        menu = await fetchSenateVoteMenu(year);
        menus.set(year, menu);
      }
      for (const entry of menu
        .filter((e) => e.date === day)
        .sort((a, b) => a.voteNumber - b.voteNumber)) {
        if (pastDeadline()) return { rollCalls, partial: true, unpublished };
        roster ??= await fetchSenateMemberRoster();
        const rc = await fetchSenateRollCall(year, entry.voteNumber);
        await delay(FETCH_SPACING_MS);
        if (!rc) {
          unpublished.push(entry.voteNumber);
          continue;
        }
        // senate.gov keys senators by LIS id; resolve bioguide ids through the
        // Senate's roster of sitting senators (Voteview supplies them
        // directly). Whoever has left is looked up by findMembers.
        const lisToBioguide = roster;
        rollCalls.push({
          ...rc,
          voters: rc.voters.map((v) => ({
            ...v,
            bioguideId:
              v.bioguideId ??
              (v.lisId ? lisToBioguide.get(v.lisId) : null) ??
              null,
          })),
        });
      }
    }
    return { rollCalls, partial: false, unpublished };
  };

  const fromVoteview: DayReader = async (day, pastDeadline) => {
    const rollCalls: ParsedRollCall[] = [];
    for (const year of sessionYears(day)) {
      let menu = voteviewMenus.get(year);
      if (!menu) {
        menu = await fetchVoteviewSenateMenu(year);
        voteviewMenus.set(year, menu);
      }
      // The index already names each vote's bill, and only bill-linked roll
      // calls are stored, so nominations and the like aren't fetched at all.
      for (const entry of menu
        .filter((e) => e.date === day && e.billId !== null)
        .sort((a, b) => a.voteNumber - b.voteNumber)) {
        if (pastDeadline()) return { rollCalls, partial: true };
        rollCalls.push(await fetchVoteviewSenateRollCall(entry));
        await delay(FETCH_SPACING_MS);
      }
    }
    return { rollCalls, partial: false };
  };

  return async (day, pastDeadline) => {
    if (!useVoteview) {
      try {
        return await fromSenateGov(day, pastDeadline);
      } catch (error) {
        if (!axios.isAxiosError(error)) throw error;
        useVoteview = true;
        console.warn(
          `[fetch-votes] senate.gov unavailable (${error.message}); reading the Senate from Voteview for the rest of this run`,
        );
      }
    }
    return fromVoteview(day, pastDeadline);
  };
}

interface ChamberWalk {
  chamber: VoteChamber;
  read: DayReader;
  /** First ET day this chamber walks. */
  from: string;
  /** Earlier runs have waited for that day's votes as long as they may. */
  waitedOut: boolean;
  failed: boolean;
  /** The first day this run with something still missing (within
   *  HOLD_INCOMPLETE_DAYS). The chamber's cursor stays here; later days are
   *  still read and stored. */
  heldAt: string | null;
}

/**
 * Walk forward day by day (ET) to today, reading each chamber's roll calls
 * for the day and writing them before advancing that chamber's cursor past
 * it. The chambers share the day loop and the deadline but nothing else: one
 * whose source fails stops there for this run, its cursor left for the next
 * run (and the watchdog), while the other carries on.
 */
export async function fetchVotesFunction(opts: FetchVotesOptions = {}) {
  const started = Date.now();
  const deadlineMs = opts.deadlineMs ?? Number.POSITIVE_INFINITY;
  const pastDeadline = () => Date.now() - started > deadlineMs;

  try {
    const now = dayjs();
    const today = easternDay(now.toDate());
    const holdFrom = easternDay(
      now.subtract(HOLD_INCOMPLETE_DAYS, "day").toDate(),
    );
    const files = legislatorFiles();
    const readers: [VoteChamber, DayReader][] = [
      ["house", houseReader()],
      ["senate", senateReader()],
    ];
    // A calendar date (UTC midnight), where a cursor is an instant.
    const since = opts.since?.toISOString().slice(0, 10);
    const walks: ChamberWalk[] = [];
    for (const [chamber, read] of readers) {
      // Saved before the walk: a run that stopped on its first day would leave
      // the cursor where it was, and the next would skip the backfill.
      if (since) await saveCursor(chamber, noonOf(since));
      const { from, waitedOut } = since
        ? { from: since, waitedOut: false }
        : await resolveStart(chamber, now);
      walks.push({
        chamber,
        read,
        from,
        waitedOut,
        failed: false,
        heldAt: null,
      });
    }

    const errors: unknown[] = [];
    let day = walks.reduce((min, w) => (w.from < min ? w.from : min), today);
    walk: while (day <= today && walks.some((w) => !w.failed)) {
      // Stop between days (never mid-write) once the budget is spent. The
      // cursors are already at the last completed day, so the next run resumes.
      if (pastDeadline()) {
        console.log(
          `[fetch-votes] deadline reached at ${day}; resuming next run`,
        );
        break;
      }

      for (const w of walks) {
        if (w.failed || day < w.from) continue;
        try {
          const {
            rollCalls,
            partial,
            unpublished = [],
            failure,
          } = await w.read(day, pastDeadline);
          // Write whatever was gathered — rows are idempotent, so a partial
          // day is safe to keep — but only advance the cursor past a complete
          // day.
          const { leftOut, error } = await persistRollCalls(rollCalls, files);
          console.log(
            `[fetch-votes] ${day} ${w.chamber}: ${rollCalls.length} roll calls` +
              (unpublished.length > 0
                ? ` (not posted yet: ${unpublished.join(", ")})`
                : "") +
              (leftOut.length > 0
                ? ` (no record to store votes under: ${leftOut.join(", ")})`
                : "") +
              (partial
                ? " (partial — deadline reached, redoing next run)"
                : ""),
          );
          if (failure) throw failure;
          if (partial) break walk;

          if (unpublished.length + leftOut.length > 0 && !w.heldAt) {
            if (day >= holdFrom) {
              w.heldAt = day;
              console.log(
                `[fetch-votes] holding the ${w.chamber} cursor at ${day} until its votes are complete`,
              );
            } else if (error && !(w.waitedOut && day === w.from)) {
              throw error;
            } else {
              console.warn(
                `[fetch-votes] ${w.chamber} votes of ${day} are still incomplete; moving on`,
              );
            }
          }

          // Advance the cursor only after the day's writes succeed. If a later
          // day throws, the cursor stays at the last fully-ingested day rather
          // than jumping to now and stranding the gap. Today's run stores
          // `now`, so the next run re-walks today for roll calls cast later
          // this evening.
          //
          // A held chamber writes its held day instead, every day, even when
          // that moves the cursor back: a cursor already past the held day
          // would let it drop out of the overlap re-walk. Writing the row also
          // keeps its updatedAt current, so ingest-health's stale-cursor check
          // sees the runs completing: a vote senate.gov hasn't posted isn't a
          // stall of ours, and the Senate vote check pages if it stays missing.
          await saveCursor(
            w.chamber,
            w.heldAt
              ? noonOf(w.heldAt)
              : day === today
                ? now.toDate()
                : noonOf(nextDay(day)),
          );
        } catch (error) {
          w.failed = true;
          errors.push(error);
          console.error(
            `[fetch-votes] ${w.chamber} stopped at ${day}; resuming there next run:`,
            error instanceof Error ? error.message : error,
          );
        }
      }

      day = nextDay(day);
    }

    // Errors propagate so the caller (cron route) surfaces a 500 instead of a
    // false success. A hard failure outranks a transient one, so a chamber
    // that is genuinely broken still pages while the other merely backs off.
    if (errors.length > 0) {
      throw errors.find((e) => !isTransientCongressError(e)) ?? errors[0];
    }
    console.log("Votes fetched and stored successfully.");
  } finally {
    await prisma.$disconnect();
  }
}

/** Noon UTC is the same calendar date in ET, so easternDay() reads it back as
 *  that day. */
function noonOf(day: string): Date {
  return new Date(`${day}T12:00:00Z`);
}

async function saveCursor(chamber: VoteChamber, cursor: Date): Promise<void> {
  const key = CURSOR_KEYS[chamber];
  await prisma.ingestCursor.upsert({
    where: { key },
    update: { cursor },
    create: { key, cursor },
  });
}

/**
 * Where a chamber's day-by-day walk starts when no explicit `since` (manual/
 * admin deep backfill) was given.
 *
 *   - Walk from min(saved cursor, now - OVERLAP_DAYS): a healthy cursor still
 *     re-walks the overlap window (self-heal), while a cursor stalled by an
 *     outage is honored so the whole gap is recovered.
 *   - No cursor yet: the pre-split shared cursor if there is one, else just
 *     the overlap window (first run).
 *
 * The cursor is written after each day, so an old one that hasn't been written
 * for MAX_STOP_HOURS is where the runs since have stopped. One at the day that
 * has just left the hold window has been held there all week.
 */
async function resolveStart(
  chamber: VoteChamber,
  now: Dayjs,
): Promise<Pick<ChamberWalk, "from" | "waitedOut">> {
  const overlapStart = now.subtract(OVERLAP_DAYS, "day");
  const rows = await prisma.ingestCursor.findMany({
    where: { key: { in: [CURSOR_KEYS[chamber], LEGACY_CURSOR_KEY] } },
  });
  const cursorRow =
    rows.find((r) => r.key === CURSOR_KEYS[chamber]) ??
    rows.find((r) => r.key === LEGACY_CURSOR_KEY);
  if (cursorRow && dayjs(cursorRow.cursor).isBefore(overlapStart)) {
    const from = easternDay(cursorRow.cursor);
    const justLeft = now.subtract(HOLD_INCOMPLETE_DAYS + 1, "day");
    return {
      from,
      waitedOut:
        from === easternDay(justLeft.toDate()) ||
        dayjs(cursorRow.updatedAt).isBefore(
          now.subtract(MAX_STOP_HOURS, "hour"),
        ),
    };
  }
  return { from: easternDay(overlapStart.toDate()), waitedOut: false };
}

/** The noon the session of `year` opens, in the votes' ET wall-clock time. */
function opening(year: number): Date {
  return new Date(Date.UTC(year, 0, 3, 12));
}

/**
 * Highest House roll number stored for the session that began in `year` and
 * cast before `before` (0 if none). Roll numbers restart every session, so the
 * lookup starts at the noon it opened. Only bill-linked roll calls are stored,
 * so a few non-bill roll calls after it get re-read — cheap and idempotent.
 */
async function newestStoredHouseRoll(
  year: number,
  before: Date,
): Promise<number> {
  const row = await prisma.representativeVote.aggregate({
    _max: { rollCallNumber: true },
    where: {
      chamber: "house",
      votedAt: { gte: opening(year), lt: before },
    },
  });
  return row._max.rollCallNumber ?? 0;
}

/**
 * Write a batch of roll calls with bulk operations: a findMany each for bills,
 * members and the rows already stored (plus a create pass for any bill or
 * member we don't have yet), then one createMany for the new votes. Returns
 * what had to be left out, in words; empty when everything is stored. With it
 * comes the error, if that's because a bill couldn't be fetched.
 *
 * Deliberate semantics:
 *
 * 1. Only roll calls tied to a bill are stored (nominations, quorum calls,
 *    adjournment motions have no bill to attach to).
 *
 * 2. Bill rows are owned by fetch-bills / refresh-bill-metadata. A bill we
 *    don't have yet is created through fetch-bills' own single-bill path, so
 *    it gets the same shape as every other row; existing bills are never
 *    touched here. That path calls every bill "introduced". One with a recorded
 *    vote has moved since, so its action log is read right away.
 *
 * 3. A stored roll call is made to match the official record: a member's vote
 *    it lacks is added, and one that differs is corrected, as are the time and
 *    category. Otherwise re-reading a roll call that was stored incomplete, or
 *    with a wrong time, would leave it with rows of two kinds. What already
 *    matches isn't sent again.
 */
async function persistRollCalls(
  rollCalls: ParsedRollCall[],
  files: LegislatorFiles,
): Promise<{ leftOut: string[]; error?: unknown }> {
  const linked = rollCalls.filter(
    (rc): rc is ParsedRollCall & { billId: string } => rc.billId !== null,
  );
  if (linked.length === 0) return { leftOut: [] };

  // ── Bills ──
  const billIds = [...new Set(linked.map((rc) => rc.billId))];
  const findBills = () =>
    prisma.bill.findMany({
      where: { billId: { in: billIds } },
      select: { id: true, billId: true },
    });
  let bills = await findBills();
  let error: unknown;
  const missing = billIds.filter((id) => !bills.some((b) => b.billId === id));
  if (missing.length > 0) {
    [error] = await fetchSpecificBills(missing);
    bills = await findBills();
    const created = missing.filter((id) => bills.some((b) => b.billId === id));
    if (created.length > 0) await fetchBillActionsFunction(created);
  }
  const billRowId = new Map(bills.map((b) => [b.billId, b.id]));
  const leftOut = new Set(
    billIds.filter((id) => !billRowId.has(id)).map((id) => `bill ${id}`),
  );
  const storable = linked.flatMap((rc) => {
    const billId = billRowId.get(rc.billId);
    return billId ? [{ ...rc, billId }] : [];
  });
  if (storable.length === 0) return { leftOut: [...leftOut], error };

  // ── Members ──
  const memberId = await findMembers(
    storable.flatMap((rc) => rc.voters),
    files,
  );

  // ── Votes ──
  const stored = await prisma.representativeVote.findMany({
    where: {
      OR: storable.map(({ billId, rollCallNumber }) => ({
        billId,
        rollCallNumber,
      })),
    },
  });
  const added: Prisma.RepresentativeVoteCreateManyInput[] = [];
  for (const { billId, chamber, rollCallNumber, category, ...rc } of storable) {
    const rows = stored.filter(
      (r) => r.billId === billId && r.rollCallNumber === rollCallNumber,
    );
    const rowByMember = new Map(rows.map((r) => [r.representativeId, r]));
    // The two chambers can reach the same number on the same bill, and so can
    // one chamber's two sessions.
    const isThisRollCall = (r: (typeof rows)[number]) =>
      r.chamber === chamber &&
      r.votedAt !== null &&
      Math.abs(r.votedAt.getTime() - rc.votedAt.getTime()) < SAME_ROLL_CALL_MS;
    // Voteview gives only the date. If senate.gov's time for it was stored by
    // an earlier read, keep that.
    const timed = isDateOnly(rc.votedAt)
      ? rows.find(
          (r) =>
            r.chamber === chamber &&
            r.votedAt !== null &&
            !isDateOnly(r.votedAt) &&
            votedAtDate(r.votedAt) === votedAtDate(rc.votedAt),
        )
      : undefined;
    const votedAt = timed?.votedAt ?? rc.votedAt;

    const wrong = new Map<string, number[]>();
    for (const v of rc.voters) {
      if (!v.vote) continue;
      const representativeId = memberId(v);
      if (!representativeId) {
        leftOut.add(
          `${v.lastName} (${v.state}, ${v.bioguideId ?? v.lisId ?? "no id"})`,
        );
        continue;
      }
      const row = rowByMember.get(representativeId);
      if (!row) {
        added.push({
          representativeId,
          billId,
          vote: v.vote,
          rollCallNumber,
          // Lowercase at write time so the every-10-min vote-recency query
          // (vote-recency.ts) can use an exact-match index, not ILIKE.
          chamber,
          votedAt,
          category,
        });
      } else if (!isThisRollCall(row)) {
        // The table holds one vote per member, bill and number.
        console.warn(
          `[fetch-votes] can't store ${v.lastName}'s ${chamber} vote ${rollCallNumber} of ${votedAtDate(rc.votedAt)}: another roll call on that bill has the same number`,
        );
      } else if (
        row.vote !== v.vote ||
        row.category !== category ||
        row.votedAt?.getTime() !== votedAt.getTime()
      ) {
        wrong.set(v.vote, [...(wrong.get(v.vote) ?? []), row.id]);
      }
    }
    for (const [vote, ids] of wrong) {
      await prisma.representativeVote.updateMany({
        where: { id: { in: ids } },
        data: { vote, votedAt, category },
      });
    }
  }
  if (added.length > 0) {
    // skipDuplicates: a manual run and the hourly one can overlap.
    await prisma.representativeVote.createMany({
      data: added,
      skipDuplicates: true,
    });
  }
  return { leftOut: [...leftOut], error };
}

/** Midnight in a votedAt means the source gave only the day (Voteview). */
function isDateOnly(votedAt: Date): boolean {
  return votedAt.toISOString().endsWith("T00:00:00.000Z");
}

/**
 * Look up the row of everyone who voted, creating a member we don't hold from
 * the legislators files. Each file is downloaded only if somebody isn't found
 * without it, which in an ordinary hour is nobody.
 *
 * By id only. A name and a state don't identify a senator: Darline Graham took
 * Lindsey Graham's South Carolina seat in July 2026, and matching on "Graham,
 * SC" could file one's votes under the other.
 */
async function findMembers(
  voters: ParsedVoter[],
  files: LegislatorFiles,
): Promise<(v: ParsedVoter) => number | undefined> {
  // The Senate's own files name a senator by LIS id alone, and its roster has
  // only the sitting ones.
  const bioguideByLis = new Map<string, string>();
  const bioguideId = (v: ParsedVoter) =>
    v.bioguideId ?? bioguideByLis.get(v.lisId ?? "");
  for (const load of [files.current, files.historical]) {
    if (voters.every((v) => bioguideId(v) || !v.lisId)) break;
    for (const { id } of await load()) {
      if (id.lis) bioguideByLis.set(id.lis, id.bioguide);
    }
  }

  const wanted = new Set(voters.flatMap((v) => bioguideId(v) ?? []));
  const rows = await prisma.representative.findMany({
    where: { bioguideId: { in: [...wanted] } },
    select: { id: true, bioguideId: true },
  });
  const rowId = new Map(rows.map((r) => [r.bioguideId, r.id]));
  for (const sitting of [true, false]) {
    if (rowId.size === wanted.size) break;
    const people = await (sitting ? files.current() : files.historical());
    for (const legislator of people) {
      const { bioguide } = legislator.id;
      if (!wanted.has(bioguide) || rowId.has(bioguide)) continue;
      const member = memberFields(legislator);
      if (!member) continue;
      rowId.set(bioguide, await createMember(prisma, member, sitting));
      console.log(
        `[fetch-votes] added ${member.firstName} ${member.lastName} (${bioguide}), who had no row`,
      );
    }
  }
  return (v) => rowId.get(bioguideId(v) ?? "");
}

if (require.main === module) {
  // Optional CLI arg: a YYYY-MM-DD start date for a manual deep backfill.
  const sinceArg = process.argv[2];
  const since = sinceArg ? new Date(`${sinceArg}T00:00:00Z`) : undefined;
  fetchVotesFunction({ since }).catch((err) => {
    console.error("fetch-votes failed:", err);
    process.exitCode = 1;
  });
}
