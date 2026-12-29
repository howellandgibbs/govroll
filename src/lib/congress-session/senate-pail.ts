import { easternTime } from "./format";
import { addDays } from "./schedule";
import type { FloorReport, Meeting } from "./types";

/**
 * What the Senate's floor page ("PAIL") says about the Senate's last and next
 * meetings.
 *
 * URL: https://www.senate.gov/legislative/floor_activity_pail.htm
 *
 * The page lists two meetings, in prose:
 *
 *   Thursday, Dec 31, 2026
 *     Convene for a pro forma session at 12:00 p.m.
 *   Previous Meeting
 *   Monday, Dec 28, 2026
 *     The Senate convened at 1:00 p.m. for a pro forma session.
 *
 * It's edited by hand, and only once a meeting is over. So while the Senate
 * sits, the first entry goes on saying "Convene at 10:00 a.m.", overnight too.
 * Days are usually padded ("Jan 05") but not always, and in 2024 the time came
 * first ("9:30 a.m.: Convene for a pro forma session.").
 *
 * Like the Clerk reader, every failure mode returns null and the status falls
 * back on votes and the calendar.
 */

const FETCH_TIMEOUT_MS = 10_000;
const USER_AGENT = "Govroll/1.0 (+https://govroll.com; civic transparency)";
const URL_PAIL = "https://www.senate.gov/legislative/floor_activity_pail.htm";

/** The longest sitting of 2025-26 ran about 35 hours. A first entry due longer
 *  ago than this means the page has been left behind. */
const PAGE_STALE_MS = 48 * 60 * 60 * 1000;

/** A Senate roll call takes at least 15 minutes, so a shorter meeting had none.
 *  The page doesn't always call one a pro forma session: on Feb 19, 2026 it had
 *  the Senate convening at 2:00 p.m. and adjourning at 2:00 p.m. */
const SHORTEST_VOTE_MS = 15 * 60 * 1000;

export async function getSenateFloorReport(
  now: Date = new Date(),
): Promise<FloorReport | null> {
  try {
    const res = await fetch(URL_PAIL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
      cache: "no-store",
    });
    return res.ok ? readSenatePage(await res.text(), now) : null;
  } catch {
    return null;
  }
}

const HEADING =
  /(?:Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day, ([A-Z][a-z]{2})[a-z]* (\d{1,2}), (\d{4})/g;
const TIME = String.raw`(\d{1,2}:\d{2} [ap]\.m\.)`;
const FIRST_TIME = new RegExp(TIME);
const CONVENED = new RegExp(`convened at ${TIME}`);
/** "adjourned at 6:28 p.m.", "adjourned on Dec 20 at 4:24 a.m." or, as it was
 *  written until early 2025, "adjourned at 1:24 a.m. on Saturday, December 21". */
const ADJOURNED = new RegExp(
  String.raw`(?:adjourned|recessed)(?: sine die)?(?: on \w+ (\d+))? at ${TIME}(?: on \w+day, \w+ (\d+))?`,
);

/** Exported for tests. */
export function readSenatePage(html: string, now: Date): FloorReport | null {
  const [upcoming, previous] = pageText(html).split("Previous Meeting");
  if (previous === undefined) return null;

  const first = entry(upcoming, -1);
  const time = first?.text.match(FIRST_TIME);
  if (!first || !time) return null;
  const at = easternTime(first.day, clock(time[1]));
  const proForma = /pro forma/i.test(first.text);

  if (at > now) {
    return {
      source: "senate_pail",
      latest: previousMeeting(previous),
      next: { at, proForma },
    };
  }
  if (now.getTime() - at.getTime() > PAGE_STALE_MS) return null;
  return {
    source: "senate_pail",
    latest: { convenedAt: at, adjournedAt: null, proForma, sineDie: false },
    next: null,
  };
}

function previousMeeting(text: string): Meeting | null {
  const last = entry(text, 0);
  const convened = last?.text.match(CONVENED);
  if (!last || !convened) return null;
  const convenedAt = easternTime(last.day, clock(convened[1]));
  const sineDie = /sine die/i.test(last.text);
  const proForma = /pro forma/i.test(last.text);

  const adjourned = last.text.match(ADJOURNED);
  if (!adjourned) {
    // The page gives no closing time for a pro forma session. For any other
    // meeting there's no telling when it ended.
    return proForma
      ? { convenedAt, adjournedAt: convenedAt, proForma, sineDie }
      : null;
  }
  const [, dateBefore, time, dateAfter] = adjourned;
  const date = Number(dateBefore ?? dateAfter ?? 0);
  // A sitting can run into another day, which the page doesn't always name.
  const adjournedAt = [0, 1, 2, 3]
    .map((n) => addDays(last.day, n))
    .filter((day) => !date || Number(day.slice(8)) === date)
    .map((day) => easternTime(day, clock(time)))
    .find((at) => at >= convenedAt);
  if (!adjournedAt) return null;
  const length = adjournedAt.getTime() - convenedAt.getTime();
  return {
    convenedAt,
    adjournedAt,
    proForma: proForma || length < SHORTEST_VOTE_MS,
    sineDie,
  };
}

/** One dated entry (0 the first, -1 the last): its day and what it says. */
function entry(
  text: string,
  index: 0 | -1,
): { day: string; text: string } | null {
  const heading = [...text.matchAll(HEADING)].at(index);
  if (!heading) return null;
  const month = "JanFebMarAprMayJunJulAugSepOctNovDec".indexOf(heading[1]) / 3;
  return {
    day: [
      heading[3],
      String(month + 1).padStart(2, "0"),
      heading[2].padStart(2, "0"),
    ].join("-"),
    text: text.slice(heading.index + heading[0].length).slice(0, 400),
  };
}

/** "1:05 p.m." → "13:05" */
function clock(time: string): string {
  const [hour, rest] = time.split(":");
  const pm = rest.includes("p");
  return `${String((Number(hour) % 12) + (pm ? 12 : 0)).padStart(2, "0")}:${rest.slice(0, 2)}`;
}

function pageText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}
