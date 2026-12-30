/**
 * GovTrack stores Senate votes as "Yea"/"Nay" and House votes as
 * "Aye"/"No". This module is the single source of truth for treating
 * those equivalently, so a House "No" doesn't accidentally compare as
 * a different position from a Senate "Nay" (or get mis-styled).
 *
 * Anywhere you see a string vote value flowing from `RepresentativeVote.vote`
 * through to a comparison, label, or color, route it through this module.
 *
 * It also owns the GovTrack vote-category vocabulary — what counts as a
 * substantive "passage" vote vs. a procedural step — since that vocabulary
 * shows up in alignment math, in UI labels, and in the AI prompt builder.
 */
import type { RollCallResult, SetAsideMotion } from "./roll-call-result";

export type NormalizedRepVote =
  | "Yes"
  | "No"
  | "Present"
  | "Not Voting"
  | "Unknown";

export type AlignmentStatus = "match" | "mismatch" | "incomparable";

const YES_VALUES = new Set(["Yea", "Aye"]);
const NO_VALUES = new Set(["Nay", "No"]);

export function isYesVote(vote: string | null | undefined): boolean {
  return typeof vote === "string" && YES_VALUES.has(vote);
}

export function isNoVote(vote: string | null | undefined): boolean {
  return typeof vote === "string" && NO_VALUES.has(vote);
}

export function isAbsentVote(vote: string | null | undefined): boolean {
  return vote === "Present" || vote === "Not Voting";
}

/** Map a raw GovTrack rep vote value to a plain-English label. */
export function normalizeRepVote(
  vote: string | null | undefined,
): NormalizedRepVote {
  if (isYesVote(vote)) return "Yes";
  if (isNoVote(vote)) return "No";
  if (vote === "Present") return "Present";
  if (vote === "Not Voting") return "Not Voting";
  return "Unknown";
}

/**
 * Compare a representative's vote (raw GovTrack value: "Yea"/"Nay"/"Aye"/"No"/
 * "Present"/"Not Voting") against a user's vote ("For"/"Against"/"Abstain").
 *
 * Returns "incomparable" when either side has no opinion to compare —
 * the user abstained, or the rep was Present/Not Voting.
 */
export function repAlignsWithUser(
  repVote: string | null | undefined,
  userVote: string | null | undefined,
): AlignmentStatus {
  if (!userVote || userVote === "Abstain") return "incomparable";
  if (isAbsentVote(repVote)) return "incomparable";
  const repYes = isYesVote(repVote);
  const repNo = isNoVote(repVote);
  if (!repYes && !repNo) return "incomparable";
  if (userVote === "For" && repYes) return "match";
  if (userVote === "Against" && repNo) return "match";
  return "mismatch";
}

/**
 * GovTrack vote categories that represent a substantive yea/nay on the
 * bill itself — final passage, passage under suspension of the rules,
 * or a veto override. These are the votes the alignment score weighs;
 * cloture and procedural motions don't count, since a member can vote
 * yes on cloture and no on passage (or vice versa) and the substantive
 * position is the passage vote.
 */
export const PASSAGE_CATEGORIES: ReadonlySet<string> = new Set([
  "passage",
  "passage_suspension",
  "veto_override",
]);

export function isPassageCategory(
  category: string | null | undefined,
): boolean {
  return typeof category === "string" && PASSAGE_CATEGORIES.has(category);
}

/**
 * Whether a roll call settled what became of a bill: one on passage, or one that
 * put it aside instead. A motion to put it aside that failed settled nothing.
 */
export function settlesBill(rollCall: {
  category: string | null;
  /** Absent from responses sent before /api/votes had it. */
  result?: Pick<RollCallResult, "carried" | "motion"> | null;
}): boolean {
  const { category, result } = rollCall;
  return isPassageCategory(category) || !!(result?.motion && result.carried);
}

/**
 * Short, plain-English label for a GovTrack vote category. Used as the
 * row identity when distinguishing multiple roll calls on the same bill
 * — e.g. a budget bill with a passage vote, a cloture vote, and three
 * amendment votes all show up under the same bill title.
 */
export function voteCategoryLabel(category: string | null | undefined): string {
  switch (category) {
    case "passage":
      return "Final passage";
    case "passage_suspension":
      return "Passage (suspension)";
    case "veto_override":
      return "Veto override";
    case "cloture":
      return "Cloture";
    case "amendment":
      return "Amendment";
    // Older rows file any vote on such a resolution as "impeachment". What the
    // House was deciding was whether to table it or send it to committee.
    case "procedural":
    case "impeachment":
      return "Procedural";
    case "recommit":
      return "Motion to recommit";
    case "nomination":
      return "Nomination";
    default:
      return "Other vote";
  }
}

/**
 * What a vote was on, to set beside a member's Yes or No so that it isn't
 * taken for their position on the bill. Null for passage, where it is theirs.
 *
 * The category is coarse, and this doesn't claim more than it says: a
 * procedural vote may have been to take a bill up or to set it aside. When the
 * bill's action log says which, that's passed as `motion` (roll-call-result).
 */
export function voteContextLabel(
  category: string | null | undefined,
  motion?: SetAsideMotion | null,
): string | null {
  if (motion === "table") return "to set it aside (table)";
  if (motion === "refer") return "to send it to committee (refer)";
  switch (category) {
    case "passage":
    case "passage_suspension":
      return null;
    case "veto_override":
      return "to override the veto";
    case "cloture":
      return "to end debate (cloture)";
    case "recommit":
      return "to send it back to committee (recommit)";
    case "amendment":
      return "on an amendment";
    case "nomination":
      return "on a related nomination";
    case "procedural":
    case "impeachment":
      return "on a procedural step";
    default:
      return "on a related question";
  }
}

export interface RollCallTally {
  yea: number;
  nay: number;
  present: number;
  notVoting: number;
}

/**
 * Bucket a roll call's raw GovTrack vote entries into yea / nay / present /
 * not-voting counts, normalizing the Senate "Yea/Nay" and House "Aye/No"
 * vocabularies through {@link isYesVote}/{@link isNoVote}. Centralizing this
 * here keeps the Aye≡Yea equivalence in one place rather than re-deriving
 * `getCount("Yea") + getCount("Aye")` at every call site.
 */
export function tallyRollCall(
  votes: { vote: string; count: number }[],
): RollCallTally {
  const tally: RollCallTally = { yea: 0, nay: 0, present: 0, notVoting: 0 };
  for (const { vote, count } of votes) {
    if (isYesVote(vote)) tally.yea += count;
    else if (isNoVote(vote)) tally.nay += count;
    else if (vote === "Present") tally.present += count;
    else if (vote === "Not Voting") tally.notVoting += count;
  }
  return tally;
}

/** Everyone who can vote. The Senate's includes the Vice President, whose vote
 *  breaks a tie and whom we don't store. */
const VOTERS: Record<string, number> = { house: 435, senate: 101 };

/** A roll call lists the absent members too, so apart from vacant seats it has
 *  everyone. One that's further short than this is missing people's votes. */
const MOST_VACANT = 0.05;

/** Passing takes a majority. Under suspension of the rules, or over a veto, it
 *  takes two-thirds of those voting. A tie falls short of both. */
function carries(category: string | null, yea: number, nay: number): boolean {
  return category === "passage" ? yea > nay : yea > 0 && yea >= 2 * nay;
}

/**
 * How a roll call on passage came out, and the count to show with it. Null when
 * what we hold can't say.
 *
 * The official result comes from the bill's action log. Until that has been
 * read, our own rows can stand in, but they're often a few short, and those
 * from 2024 far short. So they do only when nearly everyone is there and the
 * people missing couldn't have changed the outcome.
 */
export function rollCallOutcome(rollCall: {
  chamber: string | null;
  category: string | null;
  votes: { vote: string; count: number }[];
  /** Absent from responses sent before /api/votes had it. */
  result?: Pick<RollCallResult, "yeas" | "nays" | "present" | "carried"> | null;
}): { result: "Passed" | "Failed"; tally: RollCallTally } | null {
  const { chamber, category, result } = rollCall;
  const held = tallyRollCall(rollCall.votes);

  if (result) {
    const complete =
      held.yea === result.yeas &&
      held.nay === result.nays &&
      held.present === (result.present ?? held.present);
    return {
      result: result.carried ? "Passed" : "Failed",
      tally: {
        yea: result.yeas,
        nay: result.nays,
        present: result.present ?? (complete ? held.present : 0),
        // The log doesn't count absent members, so this can only be ours.
        notVoting: complete ? held.notVoting : 0,
      },
    };
  }

  const voters = VOTERS[chamber ?? ""];
  if (!voters) return null;
  const { yea, nay, present, notVoting } = held;
  const missing = Math.max(0, voters - (yea + nay + present + notVoting));
  if (missing > voters * MOST_VACANT) return null;

  const couldPass = carries(category, yea + missing, nay);
  const couldFail =
    !carries(category, yea, nay + missing) ||
    // The Senate often agrees beforehand that a bill will need 60 votes. One of
    // 2025's shutdown bills failed 55-45.
    (chamber === "senate" && yea < 60);
  if (couldPass && couldFail) return null;
  return { result: couldPass ? "Passed" : "Failed", tally: held };
}
