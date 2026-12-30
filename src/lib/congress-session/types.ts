/**
 * Shared types for the "Is Congress working right now?" status line.
 *
 * The pipeline is:
 *   sources (clerk-xml and senate-pail: what a chamber's own floor page says;
 *   vote-recency: its last roll call; calendar: its published schedule)
 *     → compute.ts turns them into a `ChamberStatus` that gets persisted to
 *   CongressChamberStatus and read by the CongressStatus pill.
 */

export type Chamber = "house" | "senate";

export type StatusCode =
  | "voting" // on the floor, with a roll call in the last hour
  | "in_session" // chamber gaveled in, no roll call in the last hour
  | "pro_forma" // in a session of a few minutes with no business, right now
  | "pre_session" // scheduled to convene later today, hasn't gaveled in yet
  | "adjourned_today" // chamber gaveled in earlier today, then gaveled out for the day
  | "recess" // inside a published multi-day recess window (District/State Work Period, holiday), or a weekend
  | "no_session" // a day off inside a working week, NOT a multi-day break
  | "adjourned_sine_die" // the session of Congress is over and the next hasn't begun
  | "unknown"; // no source resolved

export type SignalSource =
  | "clerk_xml"
  | "senate_pail"
  | "vote_recency"
  | "calendar"
  | "none";

/** One sitting of a chamber, from the opening gavel to the closing one. */
export interface Meeting {
  convenedAt: Date;
  /** Null while it's still going on. A pause during the day isn't an end. */
  adjournedAt: Date | null;
  /** A session of a few minutes with no roll calls. Null while there's no
   *  telling: the House's log only shows it once the meeting is over. */
  proForma: boolean | null;
  /** It closed the whole session of Congress. */
  sineDie: boolean;
}

/** What a chamber's own floor page says. */
export interface FloorReport {
  source: SignalSource;
  /** The meeting going on, or else the last one held. */
  latest: Meeting | null;
  /** The next one announced, always in the future. */
  next: { at: Date; proForma: boolean | null } | null;
}

/**
 * The final resolved state for a chamber, persisted to the DB and served to
 * the frontend.
 */
export interface ChamberStatus {
  chamber: Chamber;
  status: StatusCode;
  /** A short fact with no closing period: "Convened at 10:00 a.m. ET". It's up
   *  to half an hour old when read, so it gives times, never "5 min ago". */
  detail: string | null;
  source: SignalSource;
  lastActionAt: Date | null;
  nextTransitionAt: Date | null;
  nextTransitionLabel: string | null;
  /** When the chamber gavels in today; null outside `pre_session`. */
  scheduledConveneAt: Date | null;
  lastCheckedAt: Date;
}

export const CHAMBERS: readonly Chamber[] = ["house", "senate"] as const;
