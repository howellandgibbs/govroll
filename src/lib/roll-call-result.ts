/**
 * The official result of a recorded vote, read out of a bill's action log.
 *
 * Each chamber's clerk writes the count and the outcome into the log, and that
 * is what we report. Adding up the member votes we store isn't: a vote by
 * somebody missing from our member table was never stored, so most totals are a
 * few short and those from 2024 are far short. H.R. 4 passed 214-212, and the
 * site called it tied at 211.
 */
import type { Chamber } from "./bill-events";

export interface RollCallResult {
  chamber: Chamber;
  /** Starts again at 1 each year. */
  number: number;
  /** YYYY-MM-DD */
  date: string;
  yeas: number;
  nays: number;
  /** Null when the clerk lists nobody as present. */
  present: number | null;
  /**
   * Whether the question carried, in the clerk's words. The count can't settle
   * it: the bar differs by question, and the Vice President's vote is sometimes
   * left out. A point of order on S.J.Res. 98 was "agreed to" 50-50.
   */
  carried: boolean;
  /** Set when the question was to put the measure itself aside, so a yes was a
   *  vote against taking it further. */
  motion: SetAsideMotion | null;
}

export type SetAsideMotion = "table" | "refer";

// "… by the Yeas and Nays: (2/3 required): 205 - 216 (Roll no. 366)." in the
// House, "… by Yea-Nay Vote. 51 - 50. Record Vote Number: 372." in the Senate.
// The count has to be there: a motion to reconsider a vote gives its number too.
const COUNT =
  /\bby (?:the )?(?:yeas and nays|yea-nay vote|recorded vote)\b[.:]?\s*(?:\(2\/3 required\):?\s*)?(\d+) ?- ?(\d+)(?:, (\d+) present)?[.,]?\s*(\()?(?:roll no\.|record vote (?:number|no\.?):)\s*(\d+)/i;
// "Measure passed Senate, amended, roll call #103 (60-13)." before 1981.
const OLD_COUNT = /\b(house|senate)\b[^(]*\broll call #(\d+) \((\d+)-(\d+)\)/i;

// The last of these before the count is the outcome. An earlier one can be
// another vote's: "Motion to table the motion to reconsider the vote by which
// S.J. Res. 49 failed of passage (Record Vote No. 225) agreed to in Senate …".
const OUTCOME =
  /\b(not )?(passed|agreed|concurred|invoked|discharged|rejected|failed|disagreed)\b/gi;

const SET_ASIDE =
  /^On motion to (table|refer)(?: the (?:measure|resolution|bill))? (?:Agreed to|Failed)\b/;

/** Read one row of the log. Null when it isn't a counted vote. */
export function readRollCallResult({
  actionDate,
  text,
}: {
  actionDate: Date;
  text: string;
}): RollCallResult | null {
  const count = readCount(text);
  if (!count) return null;
  const outcome = [...text.slice(0, count.end).matchAll(OUTCOME)].at(-1);
  if (!outcome) return null;
  const [, not, verb] = outcome;

  return {
    chamber: count.chamber,
    number: count.number,
    date: actionDate.toISOString().slice(0, 10),
    yeas: count.yeas,
    nays: count.nays,
    present: count.present,
    carried: !not && !/rejected|failed|disagreed/i.test(verb),
    motion: (SET_ASIDE.exec(text)?.[1] as SetAsideMotion | undefined) ?? null,
  };
}

/** Every counted vote in a bill's log. Most are there twice, from the clerk
 *  and from the Library of Congress, with the same numbers. */
export function readRollCallResults(
  actions: readonly { actionDate: Date; text: string }[],
): RollCallResult[] {
  return actions.flatMap((a) => readRollCallResult(a) ?? []);
}

const MATCH_WITHIN_MS = 2 * 86_400_000;

/**
 * The official result of a roll call we store member votes for, or null when
 * the log doesn't have it. Numbers repeat from year to year, so the day has to
 * match too. Loosely, because the votes of 2024 are stored in UTC and not in
 * Washington time like the rest.
 */
export function findRollCallResult(
  results: readonly RollCallResult[],
  vote: {
    chamber: string | null;
    rollCallNumber: number | null;
    votedAt: Date | null;
  },
): RollCallResult | null {
  const { chamber, rollCallNumber, votedAt } = vote;
  if (!votedAt) return null;
  return (
    results.find(
      (r) =>
        r.number === rollCallNumber &&
        r.chamber.toLowerCase() === chamber &&
        Math.abs(Date.parse(r.date) - votedAt.getTime()) <= MATCH_WITHIN_MS,
    ) ?? null
  );
}

function readCount(text: string) {
  const row = COUNT.exec(text);
  if (row) {
    const [, yeas, nays, present, bracket, number] = row;
    return {
      end: row.index + row[0].length,
      // Only the House puts the number in brackets.
      chamber: (bracket ? "House" : "Senate") as Chamber,
      number: Number(number),
      yeas: Number(yeas),
      nays: Number(nays),
      present: present ? Number(present) : null,
    };
  }
  const old = OLD_COUNT.exec(text);
  if (old) {
    const [, chamber, number, yeas, nays] = old;
    return {
      end: old.index + old[0].length,
      chamber: (/house/i.test(chamber) ? "House" : "Senate") as Chamber,
      number: Number(number),
      yeas: Number(yeas),
      nays: Number(nays),
      present: null,
    };
  }
  return null;
}
