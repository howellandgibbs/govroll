import { parseStringPromise } from "xml2js";
import { easternDay } from "@/lib/eastern-day";
import { easternTime } from "./format";
import { addDays } from "./schedule";
import type { FloorReport, Meeting } from "./types";

/**
 * What the House Clerk's floor log says about the House's last and next
 * meetings.
 *
 * URL shape: https://clerk.house.gov/floor/YYYYMMDD.xml, one file per
 * legislative day, dated by the Eastern day it began. A day the House doesn't
 * meet has no file (404), so the look goes back to the last one that has.
 *
 * Shape, newest entry first:
 *   legislative_activity > floor_actions
 *     legislative_day_finished  @next-legislative-day-convenes="20261231T15:00"
 *     floor_action[]            @act-id
 *       action_time             @for-search="20261228T10:33:40"
 *       action_description      free text
 *
 * All times are Eastern with no zone, and no `new Date()` can read them.
 *
 * We never throw. Any failure (403, timeout, parse error, unexpected shape)
 * returns null and the status falls back on votes and the calendar.
 */

const FETCH_TIMEOUT_MS = 10_000;
const USER_AGENT = "Govroll/1.0 (+https://govroll.com; civic transparency)";

/** The House can't go more than three days, not counting Sunday, without a
 *  meeting (U.S. Const. art. I, § 5), so the last file is at most four back. */
const DAYS_BACK = 5;

/** The Clerk republishes the file every quarter hour, so a meeting that has
 *  just begun can be missing from it. */
const FILE_LAG_MS = 20 * 60 * 1000;

/** The longest pause inside a legislative day of 2025-26 was 10.6 hours. An
 *  unfinished log that has been quiet for longer has stopped, not the House. */
const LOG_STALE_MS = 12 * 60 * 60 * 1000;

/** The log never says "pro forma". Of the House's 335 meetings in 2025-26, 131
 *  ended within 43 minutes, none of them with a roll call; the rest went on for
 *  57 or more. */
const LONGEST_PRO_FORMA_MS = 45 * 60 * 1000;

/** The Clerk's codes for the gavel falling. CLOSED covers a pause during the
 *  day ("the House do now recess") as well as an adjournment. */
const CONVENED = "H20100";
const CLOSED = "H61000";

export async function getHouseFloorReport(
  now: Date = new Date(),
): Promise<FloorReport | null> {
  // One deadline for the whole look back.
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  try {
    for (let back = 0; back <= DAYS_BACK; back++) {
      const day = addDays(easternDay(now), -back);
      const res = await fetch(
        `https://clerk.house.gov/floor/${day.replaceAll("-", "")}.xml`,
        {
          signal,
          // clerk.house.gov serves Content-Type: text/xml and 406s requests
          // that ask for Accept: application/xml — keep this aligned with what
          // the server actually returns, or every cron call fails.
          headers: { "User-Agent": USER_AGENT, Accept: "text/xml" },
          cache: "no-store",
        },
      );
      if (res.status === 404) continue;
      if (!res.ok) return null;
      return await readHouseLog(await res.text(), now);
    }
  } catch {
    // fall through
  }
  return null;
}

interface ClerkAction {
  "act-id"?: string;
  action_time?: { "for-search"?: string };
  action_description?: string | { _?: string };
}

/** Exported for tests. */
export async function readHouseLog(
  xml: string,
  now: Date,
): Promise<FloorReport | null> {
  const doc = await parseStringPromise(xml, {
    explicitArray: false,
    mergeAttrs: true,
  });
  const log = doc?.legislative_activity?.floor_actions;
  const actions = list<ClerkAction>(log?.floor_action)
    .map((a) => ({
      id: a["act-id"],
      at: clerkTime(a.action_time?.["for-search"]),
      text:
        typeof a.action_description === "string"
          ? a.action_description
          : (a.action_description?._ ?? ""),
    }))
    .reverse();

  // One file can hold two meetings: on Jan 3 the old session of Congress
  // closes in the last minutes before noon and the new one opens at noon.
  let latest: Meeting | null = null;
  let lastEntryAt: Date | null = null;
  for (const { id, at, text } of actions) {
    if (!at) continue;
    lastEntryAt = at;
    if (id === CONVENED && (!latest || latest.adjournedAt)) {
      latest = {
        convenedAt: at,
        adjournedAt: null,
        proForma: null,
        sineDie: false,
      };
    } else if (id === CLOSED && latest && /adjourn/i.test(text)) {
      latest.adjournedAt = at;
      latest.sineDie = /sine die/i.test(text);
    }
  }
  if (!latest || !lastEntryAt) return null;

  if (!latest.adjournedAt) {
    if (now.getTime() - lastEntryAt.getTime() > LOG_STALE_MS) return null;
    return { source: "clerk_xml", latest, next: null };
  }

  latest.proForma =
    latest.adjournedAt.getTime() - latest.convenedAt.getTime() <
      LONGEST_PRO_FORMA_MS && !xml.includes("(Roll no.");

  const finished = list<{ "next-legislative-day-convenes"?: string }>(
    log.legislative_day_finished,
  )[0];
  const nextAt = clerkTime(finished?.["next-legislative-day-convenes"]);
  if (!nextAt || nextAt > now) {
    return {
      source: "clerk_xml",
      latest,
      next: nextAt && { at: nextAt, proForma: null },
    };
  }
  // The next meeting is due but its file isn't there yet. The House opened at
  // the minute announced 330 times out of 331 in 2025-26.
  if (now.getTime() - nextAt.getTime() > FILE_LAG_MS) return null;
  return {
    source: "clerk_xml",
    latest: {
      convenedAt: nextAt,
      adjournedAt: null,
      proForma: null,
      sineDie: false,
    },
    next: null,
  };
}

/** "20261228T10:33:40" or "20261231T15:00", Eastern. */
function clerkTime(raw: string | undefined): Date | null {
  const m = raw?.match(/^(\d{4})(\d\d)(\d\d)T(\d\d:\d\d)/);
  return m ? easternTime(`${m[1]}-${m[2]}-${m[3]}`, m[4]) : null;
}

function list<T>(node: T | T[] | undefined): T[] {
  if (node === undefined) return [];
  return Array.isArray(node) ? node : [node];
}
