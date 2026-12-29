/**
 * Client-side query helpers for representative lookups. Address-indexed
 * queries benefit from TanStack's cache: repeated visits to /bills with
 * the same address hit the cache (staleTime: 30s) instead of re-fetching.
 */

import { vacantSeats, type SeatInCongress } from "@/lib/representative-utils";

export interface RepByAddress {
  /** The one to show: see memberName(). */
  name: string;
  party: string;
  bioguideId: string;
  slug: string | null;
  chamber: string;
  state: string;
  district: string | null;
  firstName: string;
  lastName: string;
  imageUrl: string | null;
  phone: string | null;
  /** End of the current term, ISO string (or null) — see termLine(). */
  termEnd: string | null;
}

export function repsByAddressQueryKey(address: string) {
  return ["reps-by-address", address] as const;
}

/** Who represents an address, and which of its seats nobody holds. */
export async function fetchRepsByAddress(
  address: string,
  signal?: AbortSignal,
) {
  const res = await fetch("/api/representatives/by-address", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address }),
    signal,
  });
  if (!res.ok) {
    throw new Error(`Rep lookup failed (${res.status})`);
  }
  const data = await res.json();
  const reps: RepByAddress[] = data.representatives ?? [];
  return { reps, vacancies: vacantSeats(data.state, data.district, reps) };
}

export function repsForBillQueryKey(billId: number, address: string) {
  return ["reps-for-bill", billId, address] as const;
}

export interface RepsForBillResult {
  representatives: unknown[];
  /** The address's seats that nobody holds, in the chambers this bill is
   * for. */
  vacancies: SeatInCongress[];
  chamberPassage: unknown[];
  /** bioguideId of the sponsor when known. Lets the rep card label the
   * sponsor's row "Sponsored this bill" instead of treating the sponsor
   * like any other rep with no roll-call vote. */
  sponsorBioguideId: string | null;
  /** ISO date the bill was introduced — used to date the sponsorship
   * caption on the matching rep card. */
  introducedDate: string | null;
}

export async function fetchRepsForBill(
  billId: number,
  address: string,
  signal?: AbortSignal,
): Promise<RepsForBillResult> {
  const res = await fetch("/api/representatives", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, billId }),
    signal,
  });
  if (!res.ok) {
    throw new Error(`Rep-for-bill lookup failed (${res.status})`);
  }
  const data = await res.json();
  return {
    representatives: data.representatives ?? [],
    vacancies: data.vacancies ?? [],
    chamberPassage: data.chamberPassage ?? [],
    sponsorBioguideId: data.sponsorBioguideId ?? null,
    introducedDate: data.introducedDate ?? null,
  };
}
