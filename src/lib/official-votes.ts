import axios, { type AxiosRequestConfig } from "axios";
import { parseStringPromise } from "xml2js";
import { isTransientCongressError, withRetry } from "./congress-api";

/**
 * Roll-call votes straight from the chambers' own publications:
 *
 *   House  — clerk.house.gov/evs/{year}/roll{NNN}.xml (one file per roll call,
 *            numbered from 1 each session; voters carry bioguide ids).
 *   Senate — senate.gov LIS: a per-session vote menu (number + date per vote)
 *            and one XML per vote (voters carry LIS ids, mapped to bioguide via
 *            the Senate's own member roster).
 *
 * Both file votes by session, and a `year` here is the year a session began
 * in, not the year of the vote (see sessionYears).
 *
 * Replaced GovTrack's /vote + /vote_voter API in Oct 2026, when govtrack.us
 * went behind a Cloudflare bot challenge that 403s every server-side client.
 * GovTrack built its vote data from these same files, so the parsing and the
 * category vocabulary below are ported from the open-source parser it uses
 * (github.com/unitedstates/congress, congress/tasks/vote_info.py) — that keeps
 * new rows consistent with the GovTrack-era rows already in the database.
 *
 * Errors go through withRetry + axios so the cron's transient classifier
 * (isTransientCongressError) treats a 5xx/429/network drop as backpressure.
 *
 * senate.gov's Akamai WAF refused every server-side client (403, a
 * browser-only challenge) from 2026-10-23 until at least late November, and
 * answered again by 2026-12-03; while it refuses, fetch-votes reads the Senate
 * from Voteview instead (voteview.ts).
 *
 * senate.gov lists a vote in its menu before it posts the vote's file. Until
 * then the file's URL redirects to an HTML "not available" page, which
 * fetchSenateRollCall reports as null (not yet published) rather than as a
 * document that won't parse.
 */

const USER_AGENT = "Govroll/1.0 (+https://govroll.com; civic transparency)";

const http = axios.create({
  timeout: 15_000,
  responseType: "text",
  // clerk.house.gov 406s requests that ask for application/xml only.
  headers: { "User-Agent": USER_AGENT, Accept: "text/xml, application/xml" },
});

/** GET, retrying only transient failures: a refusal (senate.gov's WAF 403), a
 *  404 or a redirect is an answer, and asking again just repeats it. So is the
 *  Clerk's 500 for a number it has no file for. */
function get(url: string, config?: AxiosRequestConfig) {
  return withRetry(
    () => http.get<string>(url, config),
    2,
    1000,
    (error) => isTransientCongressError(error) && !clerkCouldNotRead(error),
  );
}

export type VoteChamber = "house" | "senate";

/** One member's position on a roll call, keyed by whatever id the source uses. */
export interface ParsedVoter {
  /** Bioguide id (House) or null when only a LIS id is known (Senate). */
  bioguideId: string | null;
  lisId: string | null;
  lastName: string;
  state: string;
  /** Raw value: "Yea" | "Nay" | "Aye" | "No" | "Present" | "Not Voting". */
  vote: string;
}

export interface ParsedRollCall {
  chamber: VoteChamber;
  congress: number;
  rollCallNumber: number;
  /**
   * US Eastern wall-clock time stored in UTC fields (19:05 ET → 19:05Z). That
   * is the convention every existing RepresentativeVote.votedAt row follows
   * (GovTrack's `created` was zone-less ET, parsed as UTC), so new rows sort
   * and window consistently with old ones.
   */
  votedAt: Date;
  /** GovTrack vocabulary, underscored: "passage", "passage_suspension", … */
  category: string;
  /** Canonical Bill.billId ("house_bill-1234-119") or null for non-bill votes. */
  billId: string | null;
  voters: ParsedVoter[];
}

// ── Vote categories ─────────────────────────────────────────────────────────

/**
 * Port of get_vote_category() from unitedstates/congress vote_info.py. Order
 * matters (first match wins). Categories are underscored to match the
 * GovTrack-era rows ("passage-suspension" → "passage_suspension").
 */
const CATEGORY_RULES: [RegExp, string][] = [
  [/^$/, "unknown"],
  // common
  [/^On Overriding the Veto/i, "veto_override"],
  [/^On Presidential Veto/i, "veto_override"],
  [
    /Objections of the President (To The Contrary )?Not ?Withstanding/i,
    "veto_override",
  ],
  [/^On Passage/i, "passage"],
  [/^On the Resolution of Ratification.*/i, "treaty"],
  [/^On (Agreeing to )?the (Joint |Concurrent )?Resolution/i, "passage"],
  [/^On (Agreeing to )?the Conference Report/i, "passage"],
  [/^On (Agreeing to )?the (En Bloc )?Amendments?/i, "amendment"],
  // senate only
  [/cloture/i, "cloture"],
  [/^On the Nomination/i, "nomination"],
  [/^Guilty or Not Guilty/i, "conviction"],
  [/^On (?:the )?Motion to Recommit/i, "recommit"],
  [/^On the Motion to Concur/i, "passage"],
  [/^On the Motion to Recede and Concur with Further Amendment/i, "passage"],
  // house only
  [
    /^(On Motion (to|that the House) )?(Concur in|Concurring|Concurring in|On Concurring|On Concurring in|Agree to|On Agreeing to) (the )?Senate (Amendment|amdt|Adt)s?/i,
    "passage",
  ],
  [
    /^(On Motion to )?Suspend (the )?Rules and (Agree|Concur|Pass)/i,
    "passage_suspension",
  ],
  [/^Call of the House$/i, "quorum"],
  [/^Call by States$/i, "quorum"],
  [/^Election of the Speaker$/i, "leadership"],
  // procedural — must stay last
  [/^On Ordering the Previous Question/i, "procedural"],
  [/^On Approving the Journal/i, "procedural"],
  [
    /^Will the House Now Consider the Resolution|On (Question of )?Consideration of the Resolution/i,
    "procedural",
  ],
  [/^On (the )?Motion to Adjourn/i, "procedural"],
  [/Authoriz(e|ing) Conferees/i, "procedural"],
  [/On the Point of Order|Sustaining the Ruling of the Chair/i, "procedural"],
  [/^On .*Motion /i, "procedural"],
  [/^On the Decision of the Chair/i, "procedural"],
  [/^Whether the Amendment is Germane/i, "procedural"],
  [/^Table Appeal of the Ruling of the Chair/i, "procedural"],
];

export function voteCategory(question: string): string {
  const q = question.trim();
  for (const [re, category] of CATEGORY_RULES) {
    if (re.test(q)) return category;
  }
  return "unknown";
}

/**
 * Port of normalize_vote_type(), also from vote_info.py, which upstream runs
 * on a Senate question before categorizing it. As with Python's re.match, a rule
 * must match from the start, and its replacement stands in for the whole
 * question ("On the Cloture Motion S. 5" → "On the Cloture Motion").
 */
const VOTE_TYPE_RULES: [RegExp, string][] = [
  [
    /^On the Resolution of Ratification.*/i,
    "On the Resolution of Ratification",
  ],
  [
    /^On (Agreeing to )?the (Joint |Concurrent )?Resolution/i,
    "On the $2Resolution",
  ],
  [/^On (Agreeing to )?the Conference Report/i, "On the Conference Report"],
  [/^On (Agreeing to )?the (En Bloc )?Amendments?/i, "On the Amendment"],
  [/^On (?:the )?Motion to Recommit/i, "On the Motion to Recommit"],
  [
    /^(On Motion to )?(Concur in|Concurring|On Concurring|Agree to|On Agreeing to) (the )?Senate (Amendment|amdt|Adt)s?/i,
    "Concurring in the Senate Amendment",
  ],
  [
    /^(On Motion to )?Suspend (the )?Rules and (Agree|Concur|Pass)(, As Amended)/i,
    "On Motion to Suspend the Rules and $3$4",
  ],
  [
    /^(?:Will the House Now Consider the Resolution|On (Question of )?Consideration of the Resolution)/i,
    "On Consideration of the Resolution",
  ],
  [/^On (the )?Motion to Adjourn/i, "On the Motion to Adjourn"],
  [/^On (the )?Cloture Motion/i, "On the Cloture Motion"],
  [/^On Cloture on the Motion to Proceed/i, "On the Cloture Motion"],
  [/^On (the )?Nomination/i, "On the Nomination"],
  [/^On Passage( of the Bill|$)/i, "On Passage of the Bill"],
  [/^On (the )?Motion to Proceed/i, "On the Motion to Proceed"],
  [
    /^On the Motion \(Motion to ((Recede )from the Senate Amendment to \S+ \d+ (and ))?Concur( with Further Amendment)?/i,
    "On the Motion to $2$3Concur$4",
  ],
  [/^On the Motion \(Motion to (.*)\)$/i, "On the Motion to $1"],
];

export function normalizeVoteType(question: string): string {
  const q = question.trim();
  for (const [re, replacement] of VOTE_TYPE_RULES) {
    const m = q.match(re);
    if (m) return replacement.replace(/\$(\d)/g, (_, i) => m[Number(i)] ?? "");
  }
  return q;
}

/**
 * A Senate vote's category, derived as upstream does: from the full question
 * text ("On the Motion (Motion to Concur in the House Amendment …)"),
 * normalized first. The short form ("On the Motion") can't tell a motion to
 * concur (passage) from a motion to waive (procedural).
 */
export function senateVoteCategory(questionText: string): string {
  return voteCategory(normalizeVoteType(questionText));
}

// ── Bill references ─────────────────────────────────────────────────────────

/** House legis-num prefixes ("H R 1234") → canonical Bill.billType. */
const HOUSE_BILL_TYPES: Record<string, string> = {
  "H R": "house_bill",
  "H RES": "house_resolution",
  "H J RES": "house_joint_resolution",
  "H CON RES": "house_concurrent_resolution",
  S: "senate_bill",
  "S RES": "senate_resolution",
  "S J RES": "senate_joint_resolution",
  "S CON RES": "senate_concurrent_resolution",
};

/** Senate document types ("H.R.") → canonical Bill.billType. */
const SENATE_BILL_TYPES: Record<string, string> = {
  "H.R.": "house_bill",
  "H.Res.": "house_resolution",
  "H.J.Res.": "house_joint_resolution",
  "H.Con.Res.": "house_concurrent_resolution",
  "S.": "senate_bill",
  "S.Res.": "senate_resolution",
  "S.J.Res.": "senate_joint_resolution",
  "S.Con.Res.": "senate_concurrent_resolution",
};

export function canonicalBillId(
  billType: string | undefined,
  number: number,
  congress: number,
): string | null {
  if (!billType || !Number.isInteger(number) || number <= 0) return null;
  return `${billType}-${number}-${congress}`;
}

/** "H R 1234" → house_bill-1234-{congress}; "QUORUM", "MOTION", "" → null. */
export function houseLegisNumToBillId(
  legisNum: string,
  congress: number,
): string | null {
  const m = legisNum.trim().match(/^(.*\S)\s+(\d+)$/);
  if (!m) return null;
  return canonicalBillId(HOUSE_BILL_TYPES[m[1]], Number(m[2]), congress);
}

// ── XML helpers ─────────────────────────────────────────────────────────────

/* eslint-disable @typescript-eslint/no-explicit-any */
function text(node: any): string {
  if (node == null) return "";
  if (typeof node === "string") return node.trim();
  if (typeof node === "object" && typeof node._ === "string") {
    return node._.trim();
  }
  return "";
}

function list<T>(node: T | T[] | undefined | ""): T[] {
  if (node == null || node === "") return [];
  return Array.isArray(node) ? node : [node];
}

function parseXml(xml: string): Promise<any> {
  return parseStringPromise(xml, { explicitArray: false });
}

const MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

function monthIndex(name: string): number | undefined {
  return MONTHS[name.slice(0, 3).toLowerCase()];
}

/** ET wall clock → Date with those fields in UTC (see ParsedRollCall.votedAt). */
function etWallClock(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
): Date {
  return new Date(Date.UTC(year, month, day, hour, minute));
}

/**
 * The sessions a vote on this ET day ("YYYY-MM-DD") can belong to, by the year
 * each began in. A session runs from noon on Jan 3 to noon on the next Jan 3:
 * the last votes of the one that began in 2012, House roll 659 and Senate vote
 * 251, were cast on Jan 1, 2013. Jan 3 can have votes of both.
 */
export function sessionYears(day: string): number[] {
  const year = Number(day.slice(0, 4));
  const monthDay = day.slice(5);
  if (monthDay < "01-03") return [year - 1];
  return monthDay === "01-03" ? [year - 1, year] : [year];
}

/** The session that began in `year`: 2025 → 119th, session 1. */
export function congressForYear(year: number): {
  congress: number;
  session: number;
} {
  return {
    congress: Math.floor((year - 1789) / 2) + 1,
    session: year % 2 === 1 ? 1 : 2,
  };
}

// ── House ───────────────────────────────────────────────────────────────────

/**
 * Parse one Clerk roll-call file. Returns null when the body isn't a roll
 * call: until Dec 29 2026 the Clerk answered a number it had no file for with
 * a 200 and a one-line error document.
 */
export async function parseHouseRollCall(
  xml: string,
): Promise<ParsedRollCall | null> {
  let doc: any;
  try {
    doc = await parseXml(xml);
  } catch {
    return null;
  }
  const root = doc?.["rollcall-vote"];
  if (!root) return null;
  const meta = root["vote-metadata"] ?? {};

  const congress = Number(text(meta.congress));
  const rollCallNumber = Number(text(meta["rollcall-num"]));
  // action-date "16-Sep-2026"; action-time carries 24h ET in @time-etz.
  const [d, mon, y] = text(meta["action-date"]).split("-");
  const month = monthIndex(mon ?? "");
  const [hh, mm] = (meta["action-time"]?.$?.["time-etz"] ?? "0:0").split(":");
  if (!congress || !rollCallNumber || month === undefined) {
    throw new Error(
      `Unrecognized House roll-call XML (congress=${congress}, roll=${rollCallNumber})`,
    );
  }

  const voters: ParsedVoter[] = list(root["vote-data"]?.["recorded-vote"]).map(
    (rv: any) => ({
      bioguideId: rv?.legislator?.$?.["name-id"] || null,
      lisId: null,
      lastName: text(rv?.legislator?.$?.["unaccented-name"] ?? rv?.legislator),
      state: rv?.legislator?.$?.state ?? "",
      vote: text(rv?.vote),
    }),
  );

  return {
    chamber: "house",
    congress,
    rollCallNumber,
    votedAt: etWallClock(Number(y), month, Number(d), Number(hh), Number(mm)),
    // Upstream files every vote described as "Impeaching …" under a category
    // of its own. Most are motions to table or refer the resolution, so the
    // question decides here, as it does for any other vote.
    category: voteCategory(text(meta["vote-question"])),
    billId: houseLegisNumToBillId(text(meta["legis-num"]), congress),
    voters,
  };
}

/**
 * Fetch roll call `n` of the session that began in `year`; null when the House
 * hasn't taken it yet.
 *
 * The files come without a list (the Clerk's own is still on its old server,
 * clerk.house.gov/evslegacy/2026/index.asp), so the newest vote is found by
 * asking for the next number until there's no file for it. That's the end only
 * if the number before has a file, the number after doesn't, and we hold no
 * newer vote of that session (`newestHeld`). Before a session's first vote
 * comes the last session's first, which shows that the Clerk is serving files
 * at all. Otherwise an outage, an address that moved or a broken file would
 * pass for the end.
 */
export async function fetchHouseRollCall(
  year: number,
  n: number,
  newestHeld = 0,
): Promise<ParsedRollCall | null> {
  const asked = await askClerk(year, n);
  if (!(asked instanceof Error)) return asked;
  if (n <= newestHeld) throw asked;
  const before = await (n > 1 ? askClerk(year, n - 1) : askClerk(year - 1, 1));
  const after = await askClerk(year, n + 1);
  if (before instanceof Error || !(after instanceof Error)) throw asked;
  return null;
}

/** A roll call, or the error that stands for "no file with that number": a
 *  404, a document that isn't a roll call (the Clerk's answer until Dec 29
 *  2026) or clerkCouldNotRead (since then). Any other failure is thrown. */
async function askClerk(
  year: number,
  n: number,
): Promise<ParsedRollCall | Error> {
  const url = `https://clerk.house.gov/evs/${year}/roll${String(n).padStart(3, "0")}.xml`;
  try {
    const { data } = await get(url);
    return (
      (await parseHouseRollCall(data)) ?? new Error(`${url} isn't a roll call`)
    );
  } catch (error) {
    if (
      axios.isAxiosError(error) &&
      (error.response?.status === 404 || clerkCouldNotRead(error))
    ) {
      return error;
    }
    throw error;
  }
}

/** A 500 saying "The vote file could not be read. Please try again later.",
 *  which the Clerk has sent since Dec 29 2026 for any number without a file. */
function clerkCouldNotRead(error: unknown): boolean {
  return (
    axios.isAxiosError(error) &&
    error.response?.status === 500 &&
    /vote file could not be read/i.test(String(error.response.data))
  );
}

// ── Senate ──────────────────────────────────────────────────────────────────

export interface SenateMenuEntry {
  voteNumber: number;
  /** ET calendar date, "YYYY-MM-DD". */
  date: string;
}

/**
 * Parse the vote menu (vote_menu_{congress}_{session}.xml) of the session that
 * began in `year`. Asked for a session with no votes yet, senate.gov answers
 * with its latest menu instead (on 2026-12-28 the 120th Congress's menu came
 * back as the 119th's), so another session's menu counts as empty.
 */
export async function parseSenateVoteMenu(
  xml: string,
  year: number,
): Promise<SenateMenuEntry[]> {
  const doc = await parseXml(xml);
  const summary = doc?.vote_summary;
  const menuYear = Number(text(summary?.congress_year));
  if (!summary || !menuYear) {
    throw new Error("Unrecognized Senate vote menu XML");
  }
  if (menuYear !== year) return [];
  const votes = list(summary.votes?.vote).flatMap((v: any) => {
    const [day, mon] = text(v?.vote_date).split("-");
    const month = monthIndex(mon ?? "");
    const voteNumber = Number(text(v?.vote_number));
    if (month === undefined || !voteNumber) return [];
    const monthDay = `${String(month + 1).padStart(2, "0")}-${day.padStart(2, "0")}`;
    return [{ voteNumber, monthDay }];
  });
  // vote_date is "30-Sep", with no year. A session's last days are the first
  // of the next January: its votes dated Jan 1 to 3 are from then if they are
  // numbered after votes from the rest of the year.
  const firstAfterJan3 = Math.min(
    ...votes.filter((v) => v.monthDay > "01-03").map((v) => v.voteNumber),
  );
  return votes.map(({ voteNumber, monthDay }) => {
    const nextYear = monthDay <= "01-03" && voteNumber > firstAfterJan3;
    return { voteNumber, date: `${nextYear ? year + 1 : year}-${monthDay}` };
  });
}

export async function fetchSenateVoteMenu(
  year: number,
): Promise<SenateMenuEntry[]> {
  const { congress, session } = congressForYear(year);
  const url = `https://www.senate.gov/legislative/LIS/roll_call_lists/vote_menu_${congress}_${session}.xml`;
  try {
    const res = await get(url);
    return parseSenateVoteMenu(res.data, year);
  } catch (error) {
    // A session with no votes yet (early January) has no menu.
    if (axios.isAxiosError(error) && error.response?.status === 404) return [];
    throw error;
  }
}

/** Parse one Senate roll-call file (vote_{congress}_{session}_{NNNNN}.xml). */
export async function parseSenateRollCall(
  xml: string,
): Promise<ParsedRollCall> {
  const doc = await parseXml(xml);
  const root = doc?.roll_call_vote;
  const congress = Number(text(root?.congress));
  const rollCallNumber = Number(text(root?.vote_number));
  // "September 30, 2026,  09:29 PM"
  const m = text(root?.vote_date).match(
    /^([A-Za-z]+)\s+(\d+),\s*(\d{4}),\s*(\d+):(\d+)\s*([AP]M)/,
  );
  const month = m ? monthIndex(m[1]) : undefined;
  if (!root || !congress || !rollCallNumber || !m || month === undefined) {
    throw new Error(
      `Unrecognized Senate roll-call XML (congress=${congress}, vote=${rollCallNumber})`,
    );
  }
  const year = Number(m[3]);
  const hour = (Number(m[4]) % 12) + (m[6] === "PM" ? 12 : 0);

  // Upstream classifies on the vote_question element, falling back to the
  // full question text and then the short <question>. Current files have no
  // vote_question, so it's the full text.
  const question =
    text(root.vote_question) ||
    text(root.vote_question_text) ||
    text(root.question);
  const title = text(root.vote_title);

  // Bill linkage, as upstream: the document when it's a bill; otherwise the
  // bill an amendment amends. "Motion to Proceed to Legislative Session"
  // votes are attached to a nomination's document and deliberately unlinked.
  let billId: string | null = null;
  const docType = text(root.document?.document_type);
  if (docType && !title.includes("Legislative Session")) {
    billId = canonicalBillId(
      SENATE_BILL_TYPES[docType],
      Number(text(root.document?.document_number)),
      Number(text(root.document?.document_congress)) || congress,
    );
  }
  if (!billId && text(root.amendment?.amendment_number)) {
    const [type, num] = text(
      root.amendment?.amendment_to_document_number,
    ).split(" ");
    billId = canonicalBillId(SENATE_BILL_TYPES[type], Number(num), congress);
  }

  const voters: ParsedVoter[] = list(root.members?.member).map((mem: any) => {
    const cast = text(mem?.vote_cast);
    return {
      bioguideId: null,
      lisId: text(mem?.lis_member_id) || null,
      lastName: text(mem?.last_name),
      state: text(mem?.state),
      // Upstream folds the live-pair variant into Present.
      vote: cast === "Present, Giving Live Pair" ? "Present" : cast,
    };
  });

  return {
    chamber: "senate",
    congress,
    rollCallNumber,
    votedAt: etWallClock(year, month, Number(m[2]), hour, Number(m[5])),
    category: senateVoteCategory(question),
    billId,
    voters,
  };
}

/** Where senate.gov redirects a vote file it hasn't posted yet. */
const SENATE_VOTE_NOT_AVAILABLE = "roll-call-vote-not-available";

/**
 * Fetch Senate vote `voteNumber` of the session that began in `year`; null when
 * senate.gov lists the vote but hasn't posted its file yet.
 *
 * senate.gov answers an unposted vote with a 301 to an HTML page
 * (/legislative/roll-call-vote-not-available.htm), so redirects aren't
 * followed: following it handed the HTML to the XML parser, which threw, and
 * failed the whole Senate walk (2026-12-03). Any other redirect is left as an
 * axios error, so fetch-votes treats senate.gov as unavailable and reads
 * Voteview instead.
 */
export async function fetchSenateRollCall(
  year: number,
  voteNumber: number,
): Promise<ParsedRollCall | null> {
  const { congress, session } = congressForYear(year);
  const padded = String(voteNumber).padStart(5, "0");
  const url = `https://www.senate.gov/legislative/LIS/roll_call_votes/vote${congress}${session}/vote_${congress}_${session}_${padded}.xml`;
  try {
    const res = await get(url, { maxRedirects: 0 });
    return parseSenateRollCall(res.data);
  } catch (error) {
    if (isNotAvailableRedirect(error)) return null;
    throw error;
  }
}

function isNotAvailableRedirect(error: unknown): boolean {
  if (!axios.isAxiosError(error) || !error.response) return false;
  const { status, headers } = error.response;
  const location = String(headers?.location ?? "");
  return (
    status >= 300 &&
    status < 400 &&
    location.includes(SENATE_VOTE_NOT_AVAILABLE)
  );
}

/** LIS member id ("S428") → bioguide id, for every sitting senator. */
export async function parseSenateMemberRoster(
  xml: string,
): Promise<Map<string, string>> {
  const doc = await parseXml(xml);
  const map = new Map<string, string>();
  for (const s of list(doc?.senators?.senator) as any[]) {
    const lis = s?.$?.lis_member_id;
    const bioguide = text(s?.bioguideId);
    if (lis && bioguide) map.set(lis, bioguide);
  }
  return map;
}

export async function fetchSenateMemberRoster(): Promise<Map<string, string>> {
  const res = await get(
    "https://www.senate.gov/legislative/LIS_MEMBER/cvc_member_data.xml",
  );
  return parseSenateMemberRoster(res.data);
}
/* eslint-enable @typescript-eslint/no-explicit-any */
