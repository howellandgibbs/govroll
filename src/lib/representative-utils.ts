// Shared utilities for representative display

import {
  isFormerMember,
  isSittingMember,
  seatOf,
  type Seat,
} from "./member-status";
import { formatOrdinal } from "./parse-bill-citation";
import { isState, placeName } from "./states";

/**
 * Roll Call encodes party by letter ONLY — D · R · I in identical
 * circular frames (`.party-node` in globals.css). Party never gets a
 * colour, a fill, or a heavier mark: red/blue would put a partisan
 * read on every screen, and node fill is already reserved for stage
 * (docs/design/roll-call.md, "the encoding law").
 */
export function partyLetter(party: string): string {
  const p = party.toLowerCase();
  if (p.includes("democrat")) return "D";
  if (p.includes("republican")) return "R";
  if (p.includes("independent")) return "I";
  if (p.includes("libertarian")) return "L";
  if (p.includes("green")) return "G";
  return "?";
}

/**
 * What to call a member: by the name they go by ("Bernie Sanders"), or else as
 * the House or the Senate lists them ("J. French Hill"). The roster's first and
 * last name would make those Bernard Sanders and J. Hill, so they're only for a
 * row the roster job hasn't given the others yet.
 */
export function memberName({
  firstName,
  lastName,
  nickname,
  officialName,
}: {
  firstName: string;
  lastName: string;
  nickname?: string | null;
  officialName?: string | null;
}): string {
  if (nickname) return `${nickname} ${lastName}`;
  return officialName ?? `${firstName} ${lastName}`;
}

/**
 * "U.S. Senator", "U.S. Representative", or what the House calls the members it
 * seats from places that aren't states. "Former" goes in front once they leave.
 */
export function chamberLabel(chamber: string, state: string): string {
  const seat = seatOf(chamber);
  if (!seat) return chamber;
  let label = "U.S. Senator";
  if (seat === "representative") {
    if (isState(state)) label = "U.S. Representative";
    else label = state === "PR" ? "Resident Commissioner" : "Delegate";
  }
  return isFormerMember(chamber) ? `Former ${label}` : label;
}

/** "SC" for a senator, "GA-13" for a House member. */
export function seatCode(state: string, district: string | null): string {
  return district ? `${state}-${district}` : state;
}

/** "U.S. Senator, SC" for a sitting member, "Former U.S. Senator for South
 *  Carolina" for somebody who has left. */
export function seatLabel({
  chamber,
  state,
  district,
}: {
  chamber: string;
  state: string;
  district: string | null;
}): string {
  const title = chamberLabel(chamber, state);
  if (!isFormerMember(chamber)) {
    return [title, seatCode(state, district)].filter(Boolean).join(", ");
  }
  // An at-large seat is stored as "At Large" or null, neither of them a number.
  const number = Number(district);
  const place = placeName(state);
  return `${title} for ${number ? `the ${formatOrdinal(number)} district of ${place}` : place}`;
}

/**
 * What to say about a member's time in office: when their seat is next on the
 * ballot, when their term ends, or when they left. Null when the date we hold
 * doesn't settle it.
 *
 * A regular term ends on Jan 3 of an odd year, and the election that fills the
 * seat is the November before. That's why a state's two senators differ: their
 * terms end in different years. Some appointments run until an election day in
 * November instead, and that election fills the seat. Splitting on mid-year
 * tells the two apart.
 *
 * Between that election and the end of the term we don't know who was
 * re-elected and who is leaving, so we give the date the term ends, which is
 * right for both. Once it's past, the roster hasn't caught up and we say
 * nothing.
 */
export function termLine(
  { chamber, termEnd }: { chamber: string; termEnd?: Date | string | null },
  now: Date = new Date(),
): string | null {
  const end = parseDate(termEnd);
  if (!end) return null;
  if (isFormerMember(chamber)) {
    return end <= now ? `Served until ${formatDay(end)}` : null;
  }
  if (!isSittingMember(chamber) || now.getTime() >= end.getTime() + DAY_MS) {
    return null;
  }
  const endYear = end.getUTCFullYear();
  const electionYear = end.getUTCMonth() >= 6 ? endYear : endYear - 1;
  return isElectionOver(electionYear, now)
    ? `Current term ends ${formatDay(end)}`
    : `Next election in November ${electionYear}`;
}

const DAY_MS = 86_400_000;

function parseDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Term dates are stored as midnight UTC, so the viewer's own timezone would
 *  move them back a day. */
function formatDay(date: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

/** Whether a year's general election, held on the Tuesday after the first
 *  Monday in November, is behind us. */
function isElectionOver(year: number, now: Date): boolean {
  const nov1 = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  const firstMonday = 1 + ((8 - nov1) % 7);
  return now.getTime() >= Date.UTC(year, 10, firstMonday + 2);
}

/** A seat in Congress, whether or not anybody holds it. */
export interface SeatInCongress {
  chamber: Seat;
  state: string;
  district: string | null;
}

/**
 * The seats that speak for a place and that nobody in `members` holds. A state
 * has two senators, and every place has one member of the House.
 */
export function vacantSeats(
  state: string | null | undefined,
  district: string | null | undefined,
  members: { chamber: string }[],
): SeatInCongress[] {
  if (!state) return [];
  const holders = (seat: Seat) =>
    members.filter((m) => m.chamber === seat).length;
  const senators = isState(state) ? 2 : 0;
  const vacant: SeatInCongress[] = [];
  for (let n = holders("senator"); n < senators; n++) {
    vacant.push({ chamber: "senator", state, district: null });
  }
  if (holders("representative") === 0) {
    vacant.push({
      chamber: "representative",
      state,
      district: district ?? null,
    });
  }
  return vacant;
}
