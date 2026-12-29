import "dotenv/config";
import type { Prisma } from "../generated/prisma/client";
import { readBillHistory } from "../lib/bill-events";
import {
  fetchBillActions,
  fetchBillRecord,
  fetchCongressBillsByUpdate,
  isQuotaError,
  isTransientCongressError,
  sponsorColumns,
  type CongressAction,
  type CongressListBill,
} from "../lib/congress-api";
import { createStandalonePrisma } from "../lib/prisma-standalone";
import { reconcileStatus } from "../lib/reconcile-bill-status";
import { followedCongresses } from "../lib/stale-bill-content";
import dayjs, { type Dayjs } from "dayjs";

const prisma = createStandalonePrisma();

// Tunables for the cursor-driven chunked ingest, sized to fit under the cron
// route's 300s Fluid Compute maxDuration: 6-hour windows (small enough that
// each window's fetch + upserts finish quickly and the cursor advances after
// every window, so a slow Congress.gov patch — or a dense backlog window full
// of brand-new bills, each needing a detail call — can't wedge progress
// mid-run), a 48-hour rewind on each run so late-arriving updates don't slip
// the cursor, and a 280s deadline enforced as a hard AbortSignal — see
// fetchBillsFunction — not just a cooperative time check an in-flight request
// can overrun.
const WINDOW_HOURS = 6;
const LOOKBACK_HOURS = 48;
// When the saved cursor is further behind than this, skip the LOOKBACK_HOURS
// rewind entirely (see fetchBillsFunction). Sized one window past the rewind so
// we never flap between rewind / no-rewind around the boundary.
const CATCHUP_THRESHOLD_HOURS = LOOKBACK_HOURS + WINDOW_HOURS;
const BACKSTOP_DAYS = 14;
const DEADLINE_MS = 280_000;
const UPSERT_CONCURRENCY = 8;
const CURSOR_KEY = "fetch-bills";

// Congress.gov returns billType uppercase (HR, S, HJRES, …). We keep the
// GovTrack-shape billType strings ("house_bill", "senate_bill", …) in the
// DB because the billId PK format depends on them and changing it would
// orphan every existing row.
const CONGRESS_TYPE_TO_GOVTRACK: Record<string, string> = {
  HR: "house_bill",
  S: "senate_bill",
  HJRES: "house_joint_resolution",
  SJRES: "senate_joint_resolution",
  HCONRES: "house_concurrent_resolution",
  SCONRES: "senate_concurrent_resolution",
  HRES: "house_resolution",
  SRES: "senate_resolution",
};

const GOVTRACK_TO_API_BILL_TYPE: Record<string, string> = {
  house_bill: "hr",
  senate_bill: "s",
  house_joint_resolution: "hjres",
  senate_joint_resolution: "sjres",
  house_concurrent_resolution: "hconres",
  senate_concurrent_resolution: "sconres",
  house_resolution: "hres",
  senate_resolution: "sres",
};

/** How Congress.gov titles a number set aside for a party's leaders to use later:
 *  "Reserved for the Speaker.", "Reserved for the Minority Leader." It lists the
 *  number like any bill, but there's no bill until somebody introduces one. */
const RESERVED_TITLE = /^reserved for the /i;

export interface FetchBillsResult {
  processed: number;
  created: number;
  updated: number;
  windows: number;
  cursor: Date;
  done: boolean;
  timedOut: boolean;
  /** Stopped early on a TRANSIENT Congress.gov error — 429 (quota), a 5xx
   *  (origin/Cloudflare hiccup, incl. 520-526), or a network drop. Not a
   *  failure: the cursor is preserved and the next run resumes once upstream
   *  recovers. A sustained outage surfaces via the ingest-health watchdog
   *  (stale cursor), not here. */
  upstreamPaused: boolean;
  elapsedMs: number;
}

/**
 * Cursor-driven ingest of bills from Congress.gov.
 *
 * Walks `updateDate` windows (not `introducedDate`) so the feed surfaces
 * both newly introduced bills and existing bills with new action — one
 * pass keeps every row in sync.
 *
 *   1. Read (or initialize) an IngestCursor row holding the last
 *      `updateDate` we processed. First run backstops `BACKSTOP_DAYS` ago.
 *   2. Rewind `LOOKBACK_HOURS` from that cursor before walking forward,
 *      so updates that arrived after our last pass don't slip through.
 *      Upserts are idempotent — re-seeing a bill is free.
 *   3. Step forward in `WINDOW_HOURS` slices, fetching the Congress.gov
 *      `/bill` list endpoint and upserting in parallel chunks.
 *   4. Bail at `DEADLINE_MS` with the cursor advanced to wherever we got.
 *      The next cron invocation resumes from there.
 *
 * Replaces the previous GovTrack-backed implementation, which lagged
 * Congress.gov by 3–5 days because GovTrack scrapes the official source
 * on its own delayed schedule.
 *
 * When `billIds` is provided (CLI/manual invocation), re-ingests those
 * specific bills and ignores the cursor.
 */
export async function fetchBillsFunction(
  billIds?: string[],
): Promise<FetchBillsResult | void> {
  if (billIds && billIds.length > 0) {
    await fetchSpecificBills(billIds);
    return;
  }

  const started = Date.now();
  const now = dayjs();

  // Enforce the 280s budget as a hard AbortSignal, not just the cooperative
  // `Date.now()` checks below. Those checks only fire BETWEEN network calls, so
  // a single slow window fetch (15s axios timeout × up to 3 withRetry attempts
  // ≈ 48s) could run past the 300s Fluid maxDuration before the next check.
  // Aborting in-flight Congress.gov requests at the deadline caps that tail so
  // we always return under the cap.
  const controller = new AbortController();
  const deadlineTimer = setTimeout(() => controller.abort(), DEADLINE_MS);

  const cursorRow = await prisma.ingestCursor.findUnique({
    where: { key: CURSOR_KEY },
  });
  // Normally rewind LOOKBACK_HOURS from the saved cursor. Congress.gov
  // re-surfaces a bill into the updateDate feed when ANY field changes,
  // and those edits commonly land hours after the bill first appeared.
  // Without the rewind, we'd miss the late-arriving update and never
  // re-check that window.
  //
  // EXCEPT while catching up from a large gap (e.g. after an ingest outage).
  // A single 50s run only clears ~LOOKBACK_HOURS worth of dense, in-session
  // windows, so the rewind exactly cancels the forward progress and the cursor
  // livelocks — it re-walks the same 48h every run and never crosses the gap.
  // When the cursor is more than CATCHUP_THRESHOLD_HOURS behind, drop the
  // rewind so every run moves strictly forward; it resumes automatically once
  // we're back within the threshold (late-update capture matters again, and the
  // sparse current feed clears many windows per run, so there's no livelock).
  const caughtUp =
    !cursorRow ||
    dayjs(cursorRow.cursor).isAfter(
      now.subtract(CATCHUP_THRESHOLD_HOURS, "hour"),
    );
  const lookbackHours = caughtUp ? LOOKBACK_HOURS : 0;
  let windowStart: Dayjs = cursorRow
    ? dayjs(cursorRow.cursor).subtract(lookbackHours, "hour")
    : now.subtract(BACKSTOP_DAYS, "day");

  let processed = 0;
  let created = 0;
  let updated = 0;
  let windows = 0;
  let timedOut = false;
  let upstreamPaused = false;

  try {
    while (windowStart.isBefore(now)) {
      if (Date.now() - started > DEADLINE_MS) {
        timedOut = true;
        break;
      }

      const tentativeEnd = windowStart.add(WINDOW_HOURS, "hour");
      const windowEnd = tentativeEnd.isAfter(now) ? now : tentativeEnd;

      let bills: CongressListBill[];
      try {
        bills = await fetchWindow({
          fromDateTime: toCongressIso(windowStart),
          toDateTime: toCongressIso(windowEnd),
          signal: controller.signal,
        });
      } catch (err) {
        // A deadline abort surfaces here as an axios cancel. Treat it like the
        // cooperative check: bail cleanly with the cursor left at the last
        // completed window, so the next run resumes from there.
        if (controller.signal.aborted) {
          timedOut = true;
          break;
        }
        // A transient upstream error — 429 (quota), a 5xx (origin/Cloudflare
        // hiccup, incl. 520-526), or a network drop — is backpressure, not a
        // failure. Stop cleanly with the cursor at the last completed window and
        // let the next 3-hourly run resume once upstream recovers, exactly like
        // the deadline path. Without this these propagated to a 500 and paged on
        // every occurrence; a SUSTAINED outage still surfaces via the
        // ingest-health watchdog (the cursor goes stale).
        if (isTransientCongressError(err)) {
          upstreamPaused = true;
          break;
        }
        throw err;
      }

      try {
        for (let i = 0; i < bills.length; i += UPSERT_CONCURRENCY) {
          if (Date.now() - started > DEADLINE_MS) {
            timedOut = true;
            break;
          }
          const chunk = bills.slice(i, i + UPSERT_CONCURRENCY);
          const results = await Promise.all(
            chunk.map((b) => upsertBillFromList(b, controller.signal)),
          );
          processed += results.length;
          for (const r of results) {
            if (r === "created") created++;
            else if (r === "updated") updated++;
          }
        }
      } catch (err) {
        // The CREATE path calls fetchBillRecord, which re-throws a 429
        // (it must not launder a quota outage into a missing date). Handle it
        // here the same way as the list-fetch above: a transient upstream stop
        // is clean and resumable, an abort is the deadline, anything else is a
        // real failure.
        if (controller.signal.aborted) {
          timedOut = true;
          break;
        }
        if (isTransientCongressError(err)) {
          upstreamPaused = true;
          break;
        }
        throw err;
      }

      if (timedOut || upstreamPaused) break;

      await prisma.ingestCursor.upsert({
        where: { key: CURSOR_KEY },
        update: { cursor: windowEnd.toDate() },
        create: { key: CURSOR_KEY, cursor: windowEnd.toDate() },
      });

      windowStart = windowEnd;
      windows++;
    }
  } finally {
    clearTimeout(deadlineTimer);
  }

  const elapsedMs = Date.now() - started;
  return {
    processed,
    created,
    updated,
    windows,
    cursor: windowStart.toDate(),
    done: !timedOut && !upstreamPaused && !windowStart.isBefore(now),
    timedOut,
    upstreamPaused,
    elapsedMs,
  };
}

/**
 * The bills Congress.gov changed in a window.
 *
 * Now and then it re-stamps much of its archive at once: 20,295 bills on the
 * morning of Aug 10 2026, 28,719 on the evening of Sep 8. That's more than a run
 * can read. We used to take the first 5,000 and move on, which left out bills of
 * this Congress that we didn't have. Its share is small (563 and 895), so when a
 * window is too big, read only the Congresses we follow.
 *
 * Should one of those ever have more than 5,000 by itself, the rest are passed
 * over: a run that can't finish a window holds up every bill after it. Any we
 * don't have, backfill-missing-bills brings in.
 */
async function fetchWindow(window: {
  fromDateTime: string;
  toDateTime: string;
  signal: AbortSignal;
}): Promise<CongressListBill[]> {
  const everything = await fetchCongressBillsByUpdate(window);
  if (everything) return everything;

  const followed: CongressListBill[] = [];
  for (const congress of followedCongresses()) {
    const bills = await fetchCongressBillsByUpdate({ ...window, congress });
    followed.push(...(bills ?? []));
  }
  return followed;
}

function toCongressIso(d: Dayjs): string {
  // Congress.gov's `/bill` endpoint wants "YYYY-MM-DDTHH:mm:ssZ".
  // dayjs.toISOString() includes milliseconds, which the endpoint silently
  // ignores but isn't part of the documented format — strip them so the
  // value matches the docs and the test fixtures.
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Create or update these bills, one at a time. One that Congress.gov doesn't
 * have is skipped. One that fails doesn't stop the others; its error is among
 * those returned.
 */
export async function fetchSpecificBills(
  billIds: string[],
): Promise<unknown[]> {
  console.log(`Fetching ${billIds.length} specific bills:`, billIds);
  const errors: unknown[] = [];
  for (const billId of billIds) {
    try {
      const synthetic = await buildListBillFromBillId(billId);
      if (!synthetic) {
        console.warn(`No bill found for ${billId}`);
        continue;
      }
      await upsertBillFromList(synthetic);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`Error fetching bill ${billId}:`, msg);
      errors.push(error);
    }
  }
  return errors;
}

/**
 * Create a bill we lack from its own record, sponsor and action history
 * included. The change feed's way of creating one calls every bill "introduced",
 * which is wrong for a bill that moved before we found it.
 *
 * Returns "unlisted" when Congress.gov has no such bill yet. Throws if it
 * couldn't say, or if the bill couldn't be stored.
 */
export async function importBill(
  billId: string,
  signal?: AbortSignal,
): Promise<"created" | "reserved" | "unlisted"> {
  const bill = await buildListBillFromBillId(billId, signal);
  if (!bill) return "unlisted";
  if (RESERVED_TITLE.test(bill.title)) return "reserved";

  const actions = await fetchBillActions(
    bill.congress,
    bill.type.toLowerCase(),
    Number(bill.number),
    signal,
  );
  // Without them, a bill that has passed would say it was only introduced.
  if (!actions) {
    throw new Error(`Congress.gov didn't give the actions of ${billId}`);
  }
  await createBill(bill, bill.introducedDate, {
    ...sponsorColumns(bill),
    ...historyColumns(bill.type, actions),
  });
  return "created";
}

function historyColumns(type: string, actions: CongressAction[]) {
  const billType = CONGRESS_TYPE_TO_GOVTRACK[type];
  return {
    currentStatus:
      reconcileStatus(
        "introduced",
        billType,
        readBillHistory(billType, actions),
      ) ?? "introduced",
    lastActionRefreshAt: new Date(),
    actions: {
      createMany: {
        data: actions
          .filter((a) => a.actionDate && a.text)
          .map((a) => ({
            actionDate: new Date(a.actionDate),
            chamber: a.chamber,
            text: a.text,
            actionType: a.type,
          })),
        // Congress.gov sometimes lists an action twice.
        skipDuplicates: true,
      },
    },
  };
}

/** The bill's own record, or null if Congress.gov has no such bill. */
async function buildListBillFromBillId(
  billId: string,
  signal?: AbortSignal,
): Promise<(CongressListBill & { introducedDate: string }) | null> {
  const parts = billId.split("-");
  if (parts.length < 3) return null;
  const [govTrackType, numberStr, congressStr] = parts;
  const apiBillType = GOVTRACK_TO_API_BILL_TYPE[govTrackType];
  const number = parseInt(numberStr, 10);
  const congress = parseInt(congressStr, 10);
  if (!apiBillType || !number || !congress) return null;

  const bill = await fetchBillRecord(congress, apiBillType, number, signal);
  if (!bill) return null;
  const { introducedDate } = bill;
  if (!introducedDate) {
    throw new Error(`Congress.gov gives no introduction date for ${billId}`);
  }

  const congressType = Object.entries(CONGRESS_TYPE_TO_GOVTRACK).find(
    ([, v]) => v === govTrackType,
  )?.[0];
  if (!congressType) return null;

  // List-shaped, so the CLI path can reuse upsertBillFromList. The title has to
  // be the real one: only this script writes titles, and the change feed won't
  // bring back a bill of an earlier Congress.
  return {
    ...bill,
    congress,
    number: numberStr,
    type: congressType,
    originChamberCode: govTrackType.startsWith("house") ? "H" : "S",
    title: bill.title ?? "(pending refresh)",
    introducedDate,
    updateDate: bill.updateDate ?? introducedDate,
    latestAction: bill.latestAction ?? {
      actionDate: introducedDate,
      text: "Introduced",
    },
  };
}

/** The feed's `updateDate` ("2026-12-10", sometimes with a time), or null. */
function parseFeedDate(value: string | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function laterOf(a: Date | null, b: Date | null): Date | null {
  if (!a || !b) return a ?? b;
  return a.getTime() >= b.getTime() ? a : b;
}

async function upsertBillFromList(
  listBill: CongressListBill,
  signal?: AbortSignal,
): Promise<"created" | "updated" | "skipped"> {
  const govTrackType = CONGRESS_TYPE_TO_GOVTRACK[listBill.type.toUpperCase()];
  if (!govTrackType) {
    console.warn(`Unknown Congress.gov bill type: ${listBill.type}`);
    return "skipped";
  }
  const number = parseInt(listBill.number, 10);
  if (!number) return "skipped";

  const billId = `${govTrackType}-${number}-${listBill.congress}`;
  const apiBillType = GOVTRACK_TO_API_BILL_TYPE[govTrackType];

  const latestActionDate = listBill.latestAction?.actionDate
    ? new Date(listBill.latestAction.actionDate)
    : null;

  const existing = await prisma.bill.findUnique({
    where: { billId },
    select: {
      title: true,
      latestActionText: true,
      latestActionDate: true,
      congressUpdatedAt: true,
    },
  });

  if (existing) {
    // Each run re-reads LOOKBACK_HOURS of the change feed, so most bills it
    // sees are ones the last run already wrote. Skip those: the read is
    // inbound and free, but every write counts against Cloud Run's 1 GB free
    // egress.
    const latestActionText = listBill.latestAction?.text ?? null;
    // Only ever moves forward: the CLI's record falls back to the bill's
    // introduction date.
    const congressUpdatedAt = laterOf(
      existing.congressUpdatedAt,
      parseFeedDate(listBill.updateDate),
    );
    if (
      existing.title === listBill.title &&
      existing.latestActionText === latestActionText &&
      existing.latestActionDate?.getTime() === latestActionDate?.getTime() &&
      existing.congressUpdatedAt?.getTime() === congressUpdatedAt?.getTime()
    ) {
      return "skipped";
    }
    // UPDATE — refresh only the fields the list endpoint owns. Don't touch
    // currentStatus / sponsor / metadata; those are managed by
    // refresh-bill-metadata and stomping them every cron tick would
    // overwrite enriched data with the leaner list response. Moving
    // congressUpdatedAt forward is what gets them re-read.
    await prisma.bill.update({
      where: { billId },
      data: {
        title: listBill.title,
        latestActionText: listBill.latestAction?.text ?? null,
        latestActionDate,
        congressUpdatedAt,
      },
    });
    return "updated";
  }

  if (RESERVED_TITLE.test(listBill.title)) return "skipped";

  // CREATE — list endpoint omits introducedDate. One extra detail call per
  // truly-new bill (chunked at UPSERT_CONCURRENCY so we don't burst the API).
  let { introducedDate: introducedDateStr } = listBill;
  if (!introducedDateStr) {
    const record = await fetchBillRecord(
      listBill.congress,
      apiBillType,
      number,
      signal,
    ).catch((error: unknown) => {
      if (isQuotaError(error)) throw error;
      return null;
    });
    introducedDateStr = record?.introducedDate;
  }
  // Fall back to latestAction.actionDate if the detail endpoint errored —
  // we'd rather create the row with an approximate date than skip a fresh
  // bill on a transient 5xx.
  if (!introducedDateStr && listBill.latestAction?.actionDate) {
    introducedDateStr = listBill.latestAction.actionDate;
  }
  if (!introducedDateStr) return "skipped";

  try {
    await createBill(listBill, introducedDateStr);
    return "created";
  } catch (error) {
    // Lose the race against a concurrent create? Treat as update so the
    // chunk doesn't fail; the row already exists.
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes("Unique constraint")) {
      await prisma.bill.update({
        where: { billId },
        data: {
          title: listBill.title,
          latestActionText: listBill.latestAction?.text ?? null,
          latestActionDate,
        },
      });
      return "updated";
    }
    console.error(`Error creating bill ${billId}:`, msg);
    return "skipped";
  }
}

/** Store a bill we don't have. `more` is what's known beyond the list's row. */
async function createBill(
  listBill: CongressListBill,
  introducedOn: string,
  more: Partial<Prisma.BillCreateInput> = {},
): Promise<void> {
  const billType = CONGRESS_TYPE_TO_GOVTRACK[listBill.type.toUpperCase()];
  const number = parseInt(listBill.number, 10);
  const introducedDate = new Date(introducedOn);
  const latestActionDate = listBill.latestAction?.actionDate
    ? new Date(listBill.latestAction.actionDate)
    : null;
  const chamber =
    listBill.originChamberCode === "H"
      ? "house"
      : listBill.originChamberCode === "S"
        ? "senate"
        : null;

  await prisma.bill.create({
    data: {
      billId: `${billType}-${number}-${listBill.congress}`,
      title: listBill.title,
      date: introducedDate,
      billType,
      currentChamber: chamber,
      currentStatus: "introduced",
      currentStatusDate: latestActionDate ?? introducedDate,
      introducedDate,
      link: `https://www.congress.gov/bill/${listBill.congress}th-congress/${billType.replace(/_/g, "-")}/${number}`,
      latestActionText: listBill.latestAction?.text ?? null,
      latestActionDate,
      congressUpdatedAt: parseFeedDate(listBill.updateDate),
      congressNumber: listBill.congress,
      ...more,
    },
  });
}

// CLI invocation
if (require.main === module) {
  const billIds = process.argv.slice(2);
  fetchBillsFunction(billIds.length > 0 ? billIds : undefined)
    .then((result) => {
      if (result) {
        console.log("Result:", JSON.stringify(result, null, 2));
      }
    })
    .finally(() => prisma.$disconnect());
}
