import axios from "axios";
import { withRetry } from "./congress-api";

/**
 * Members of Congress from the unitedstates/congress-legislators dataset
 * (public domain, maintained on GitHub, served from GitHub Pages). Two files:
 * the people in office, and everybody who has left. A person is in exactly one
 * of them, and moves within hours of a swearing-in or a departure.
 *
 * Replaced GovTrack's /role API in Oct 2026 when govtrack.us went behind a
 * Cloudflare bot challenge that 403s server-side clients. GovTrack builds its
 * member data from this same dataset, so names, party strings ("Democrat",
 * "Republican", "Independent"), district numbering (0 = at-large/delegate)
 * and term end dates are identical to the GovTrack-era rows.
 */
const BASE_URL = "https://unitedstates.github.io/congress-legislators";

export interface LegislatorTerm {
  type: "rep" | "sen";
  start: string;
  /** When the term is due to end; for somebody who has left, the day they did. */
  end: string;
  state: string;
  district?: number;
  party: string;
  /** The Washington office's number, "202-225-2211". */
  phone?: string;
}

export interface Legislator {
  /** `lis` is the Senate's own id ("S428"). Everyone who has sat there since
   *  1989 has one. */
  id: { bioguide: string; lis?: string };
  name: {
    /** The legal one for some ("Alejandro"), a short form for others ("Jim"),
     *  and now and then both ("James (Jim)"). */
    first: string;
    last: string;
    /** For some of those who go by one, "Bernie". */
    nickname?: string;
    /** As the House or the Senate lists them. Everyone who has served since
     *  late 2012 has one. */
    official_full?: string;
  };
  /** Oldest first. */
  terms: LegislatorTerm[];
}

export interface LegislatorFiles {
  /** Everyone in office (1.5 MB). */
  current: () => Promise<Legislator[]>;
  /** Everyone who has left, back to 1789 (13.5 MB). */
  historical: () => Promise<Legislator[]>;
}

/** Both files, each downloaded the first time it's asked for and then kept. */
export function legislatorFiles(): LegislatorFiles {
  let current: Promise<Legislator[]> | undefined;
  let historical: Promise<Legislator[]> | undefined;
  return {
    current: () => (current ??= fetchLegislators("legislators-current.json")),
    historical: () =>
      (historical ??= fetchLegislators("legislators-historical.json")),
  };
}

async function fetchLegislators(file: string): Promise<Legislator[]> {
  const res = await withRetry(() =>
    axios.get<Legislator[]>(`${BASE_URL}/${file}`, { timeout: 30_000 }),
  );
  if (!Array.isArray(res.data)) {
    throw new Error(`${file} did not return an array`);
  }
  return res.data;
}

/** The term a member is serving or, once they've left, the last one they did. */
export function lastTerm(legislator: Legislator): LegislatorTerm | null {
  return legislator.terms?.[legislator.terms.length - 1] ?? null;
}
