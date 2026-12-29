import { http, HttpResponse } from "msw";
import type { Legislator, LegislatorTerm } from "@/lib/congress-legislators";
import { server } from "./msw-server";

/** An entry in the unitedstates/congress-legislators files. */
export function legislator({
  bioguide,
  lis,
  first,
  last,
  nickname,
  official,
  ...term
}: {
  bioguide: string;
  lis?: string;
  first: string;
  last: string;
  nickname?: string;
  official?: string;
} & Pick<LegislatorTerm, "type" | "state"> &
  Partial<LegislatorTerm>): Legislator {
  return {
    id: { bioguide, ...(lis ? { lis } : {}) },
    name: {
      first,
      last,
      ...(nickname ? { nickname } : {}),
      ...(official ? { official_full: official } : {}),
    },
    terms: [
      {
        start: "2025-01-03",
        end: "2027-01-03",
        party: "Republican",
        ...term,
      },
    ],
  };
}

/** Serve the two files. Returns the names of those downloaded, in order. */
export function serveLegislators(files: {
  current?: Legislator[];
  historical?: Legislator[];
}): string[] {
  const downloads: string[] = [];
  server.use(
    http.get(
      "https://unitedstates.github.io/congress-legislators/legislators-:file.json",
      ({ params }) => {
        const file = params.file as keyof typeof files;
        downloads.push(file);
        return HttpResponse.json(files[file] ?? []);
      },
    ),
  );
  return downloads;
}

// Real entries, trimmed to the fields we read, as they stood on 2026-12-28.

/** Took the House seat Hern left, and the office's number with it. */
export const TEDFORD = legislator({
  bioguide: "T000493",
  first: "Mark",
  last: "Tedford",
  official: "Mark Tedford",
  type: "rep",
  state: "OK",
  district: 1,
  start: "2026-11-30",
  phone: "202-225-2211",
});

/** Went from the House to the Senate in November 2026. */
export const HERN = legislator({
  bioguide: "H001082",
  lis: "S442",
  first: "Kevin",
  last: "Hern",
  official: "Kevin Hern",
  type: "sen",
  state: "OK",
  start: "2026-11-30",
  phone: "202-224-4721",
});

/** Left the House during the 119th Congress. */
export const LAMALFA = legislator({
  bioguide: "L000578",
  first: "Doug",
  last: "LaMalfa",
  official: "Doug LaMalfa",
  type: "rep",
  state: "CA",
  district: 1,
  end: "2026-01-05",
  phone: "202-225-3076",
});

/** Two senators in turn, both "Graham, SC" in the Senate's own files. */
export const LINDSEY_GRAHAM = legislator({
  bioguide: "G000359",
  lis: "S293",
  first: "Lindsey",
  last: "Graham",
  official: "Lindsey Graham",
  type: "sen",
  state: "SC",
  start: "2021-01-03",
  end: "2026-07-11",
  phone: "202-224-5972",
});
export const DARLINE_GRAHAM = legislator({
  bioguide: "G000608",
  lis: "S441",
  first: "Darline",
  last: "Graham Nordone",
  official: "Darline Graham",
  type: "sen",
  state: "SC",
  start: "2026-07-14",
  phone: "202-224-5972",
});
