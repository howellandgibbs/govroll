import { PrismaClient } from "@/generated/prisma/client";
import { easternDay } from "@/lib/eastern-day";
import { getHouseFloorReport } from "./clerk-xml";
import { getSenateFloorReport } from "./senate-pail";
import { getLastVoteAt } from "./vote-recency";
import { getScheduleWindows } from "./calendar";
import { formatDay, formatEtTime } from "./format";
import {
  isRecess,
  isSessionDay,
  isWeekend,
  nextRecess,
  nextSessionDay,
  OPENING_DAY,
  OPENS_AT,
  windowOn,
  type ScheduleWindow,
} from "./schedule";
import type { Chamber, ChamberStatus, FloorReport, Meeting } from "./types";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** The House was still sitting 92% of the time in the hour after a roll call
 *  (2025-26 floor logs), and 69% in the second. */
const VOTING_MS = HOUR_MS;

/** How long to assume a meeting without business is still going on. Of the
 *  House's 131 in 2025-26, half were over in three minutes and all but three
 *  in 20. */
const PRO_FORMA_MS = 20 * MINUTE_MS;

export interface ChamberSources {
  /** The chamber's own floor page, or null if it couldn't be read. */
  floor: FloorReport | null;
  lastVoteAt: Date | null;
  /** Its published days off, for the whole year. */
  windows: readonly ScheduleWindow[];
}

export async function computeChamberStatus(
  prisma: PrismaClient,
  chamber: Chamber,
  now: Date = new Date(),
): Promise<ChamberStatus> {
  const [floor, lastVoteAt, windows] = await Promise.all([
    chamber === "house" ? getHouseFloorReport(now) : getSenateFloorReport(now),
    getLastVoteAt(prisma, chamber),
    getScheduleWindows(prisma, chamber),
  ]);
  return resolveChamberStatus(chamber, { floor, lastVoteAt, windows }, now);
}

/**
 * What to say about a chamber right now.
 *
 * Its own floor page comes first: it knows when the chamber last met, whether
 * it still is, and when it meets next. The published calendar says which days
 * are for business, which the House's page never does. A meeting on any other
 * day is almost always a pro forma session of a few minutes, so it's described
 * as that and doesn't count as "back". A recent roll call beats both.
 *
 * Where nothing answers, this says "unknown" rather than guess.
 */
export function resolveChamberStatus(
  chamber: Chamber,
  { floor: report, lastVoteAt, windows }: ChamberSources,
  now: Date,
): ChamberStatus {
  const today = easternDay(now);
  const floor = settle(report, now);
  const meeting = floor?.latest ?? null;
  const next = floor?.next ?? null;
  const floorSource = floor?.source ?? "none";
  const name = chamber === "house" ? "The House" : "The Senate";

  const window = windowOn(windows, today);
  const recess = window && isRecess(window) ? window : null;
  const onBreak =
    recess !== null || (isWeekend(today) && today !== OPENING_DAY);
  const dayOff = isSessionDay(today, windows) === false;

  const say = (
    status: ChamberStatus["status"],
    detail: string | null,
    source: ChamberStatus["source"],
    rest: Partial<ChamberStatus> | null = null,
  ): ChamberStatus => ({
    chamber,
    status,
    detail,
    source,
    lastActionAt: null,
    nextTransitionAt: null,
    nextTransitionLabel: null,
    scheduledConveneAt: null,
    lastCheckedAt: now,
    ...rest,
  });
  const returns = (verb = "Returns") =>
    nextSession(floor, windows, today, verb);

  // ── 1. A roll call in the last hour, with no adjournment since ─────────
  // Only votes on bills are stored, so it may not have been the last one.
  if (
    lastVoteAt &&
    lastVoteAt <= now &&
    now.getTime() - lastVoteAt.getTime() < VOTING_MS &&
    easternDay(lastVoteAt) === today &&
    !(meeting?.adjournedAt && meeting.adjournedAt >= lastVoteAt)
  ) {
    return say(
      "voting",
      `Roll call vote at ${formatEtTime(lastVoteAt)} ET`,
      "vote_recency",
      { lastActionAt: lastVoteAt, ...upcomingRecess(windows, today) },
    );
  }

  // ── 2. Sitting now ─────────────────────────────────────────────────────
  if (meeting && !meeting.adjournedAt) {
    const { convenedAt, proForma } = meeting;
    const elapsed = now.getTime() - convenedAt.getTime();
    if (proForma ?? (dayOff && elapsed < PRO_FORMA_MS)) {
      return say(
        "pro_forma",
        offDayPlan(name, convenedAt, proForma),
        floorSource,
        { lastActionAt: convenedAt, ...returns() },
      );
    }
    const convenedDay = easternDay(convenedAt);
    return say(
      "in_session",
      `Convened ${convenedDay === today ? "" : `${formatDay(convenedDay)}, `}at ${formatEtTime(convenedAt)} ET`,
      floorSource,
      { lastActionAt: convenedAt, ...upcomingRecess(windows, today) },
    );
  }

  // ── 3. Meeting later today ─────────────────────────────────────────────
  if (next && easternDay(next.at) === today) {
    const offDay = next.proForma ?? dayOff;
    const plan = offDay ? offDayPlan(name, next.at, next.proForma) : null;
    if (offDay && onBreak) return say("recess", plan, floorSource, returns());
    return say(
      "pre_session",
      today === OPENING_DAY ? "The new Congress opens today" : plan,
      floorSource,
      {
        scheduledConveneAt: next.at,
        nextTransitionAt: next.at,
        nextTransitionLabel: `Convenes at ${formatEtTime(next.at)} ET`,
      },
    );
  }

  // ── 4. Done for the day, or for good ───────────────────────────────────
  if (meeting?.adjournedAt) {
    const { convenedAt, adjournedAt, sineDie } = meeting;
    const done = { lastActionAt: adjournedAt, ...returns() };
    if (sineDie) {
      return say(
        "adjourned_sine_die",
        `${name} has held its last meeting of this session of Congress`,
        floorSource,
        done,
      );
    }
    if (easternDay(adjournedAt) === today) {
      return meeting.proForma
        ? say(
            onBreak ? "recess" : "adjourned_today",
            `${name} met briefly at ${formatEtTime(convenedAt)} ET today, with no roll call votes`,
            floorSource,
            done,
          )
        : say(
            "adjourned_today",
            `Adjourned at ${formatEtTime(adjournedAt)} ET`,
            floorSource,
            done,
          );
    }
  }

  // ── 5. Not meeting today ───────────────────────────────────────────────
  if (recess) return say("recess", recess.label, "calendar", returns());
  if (onBreak) {
    return say(
      "recess",
      "Weekend — chamber not in session",
      "calendar",
      returns(),
    );
  }
  // A day off inside a working week isn't a recess, and calling it one reads
  // as if the chamber had left town.
  if (window) {
    return say("no_session", window.label, "calendar", returns("Next session"));
  }
  if (next) {
    return say(
      "no_session",
      "No meeting scheduled today",
      floorSource,
      returns("Next session"),
    );
  }

  return say("unknown", null, "none");
}

/** Two things the floor pages are slow to say, or don't. */
function settle(floor: FloorReport | null, now: Date): FloorReport | null {
  // The day a new Congress opens. Before noon only the old one's last minutes
  // are left. From noon the new one is sitting, though the House's log can be
  // late to show it and the Senate's page says nothing until it adjourns. With
  // no page at all, that's only safe to say for an hour.
  if (easternDay(now) === OPENING_DAY) {
    if (now < OPENS_AT) {
      return {
        source: "calendar",
        latest: null,
        next: { at: OPENS_AT, proForma: false },
      };
    }
    const shown = floor?.latest && floor.latest.convenedAt >= OPENS_AT;
    if (!shown && (floor || now.getTime() - OPENS_AT.getTime() < HOUR_MS)) {
      return {
        source: "calendar",
        latest: {
          convenedAt: OPENS_AT,
          adjournedAt: null,
          proForma: false,
          sineDie: false,
        },
        next: null,
      };
    }
  }
  // A pro forma session is over in minutes, but the Senate's page can take
  // hours to say so (eleven of them on Nov 5, 2026).
  const latest = floor?.latest;
  if (
    floor &&
    latest?.proForma &&
    !latest.adjournedAt &&
    now.getTime() - latest.convenedAt.getTime() >= PRO_FORMA_MS
  ) {
    return { ...floor, latest: { ...latest, adjournedAt: latest.convenedAt } };
  }
  return floor;
}

/** A meeting today that isn't for business. The Senate's page calls it a pro
 *  forma session; for the House there's only a calendar without votes to go
 *  on, and on Dec 21, 2026 it held three anyway. */
function offDayPlan(
  name: string,
  at: Date,
  proForma: Meeting["proForma"],
): string {
  const time = `${formatEtTime(at)} ET today`;
  return proForma
    ? `${name} meets briefly at ${time}, with no votes planned`
    : `${name} meets at ${time}; its calendar lists no votes`;
}

type NextTransition = Pick<
  ChamberStatus,
  "nextTransitionAt" | "nextTransitionLabel"
>;

/**
 * When the chamber is next due to meet for business. Its page's next meeting
 * counts if the Senate doesn't call it a pro forma session, or if the House's
 * falls on a day its calendar gives to votes. Otherwise it's the calendar's
 * next session day after that meeting.
 */
function nextSession(
  floor: FloorReport | null,
  windows: readonly ScheduleWindow[],
  today: string,
  verb: string,
): NextTransition | null {
  const next = floor?.next;
  const nextDay = next ? easternDay(next.at) : today;
  const forBusiness =
    nextDay > today &&
    (next?.proForma == null
      ? isSessionDay(nextDay, windows) !== false
      : !next.proForma);
  let day = forBusiness ? nextDay : nextSessionDay(nextDay, windows);
  // The old Congress's closing minutes don't put off the new one's opening.
  if (today < OPENING_DAY && nextDay >= OPENING_DAY) day = OPENING_DAY;
  if (!day) return null;
  if (day === OPENING_DAY) {
    return {
      nextTransitionAt: OPENS_AT,
      nextTransitionLabel: `New Congress convenes ${formatDay(day)}`,
    };
  }
  // The page and the calendar can disagree: on Dec 20, 2026 the page had the
  // Senate convening the next day, in a recess, without saying it was for a
  // pro forma session. Then it's a session, but maybe not a return.
  const onCalendar = isSessionDay(day, windows);
  return {
    nextTransitionAt: new Date(`${day}T00:00:00Z`),
    nextTransitionLabel: `${onCalendar ? verb : "Next session"} ${formatDay(day)}`,
  };
}

function upcomingRecess(
  windows: readonly ScheduleWindow[],
  today: string,
): NextTransition | null {
  const current = windowOn(windows, today);
  const recess = nextRecess(today, windows);
  // Sitting through what the calendar calls a recess: the one after it isn't
  // the news.
  if (!recess || (current && isRecess(current))) return null;
  const start = new Date(`${recess.startDate}T00:00:00Z`);
  const date = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  }).format(start);
  return {
    nextTransitionAt: start,
    nextTransitionLabel: `Next recess ${date} — ${recess.label}`,
  };
}
