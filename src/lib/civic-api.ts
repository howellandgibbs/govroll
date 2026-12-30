import { getCongressStartDate, getCurrentCongress } from "./momentum";
import { prisma } from "./prisma";
import { memberName } from "./representative-utils";

/**
 * Look up representatives by address.
 *
 * Geocoding chain (fail-open to the next provider on any error/no-match):
 *   1. Geocodio — primary. Best US-residential coverage, returns CD directly,
 *      handles PO Boxes, Queens-style hyphenated numbers, and at-large states.
 *   2. US Census `onelineaddress` — free redundancy if Geocodio is down.
 *   3. Photon forward → Census reverse-by-coords — catches addresses Photon
 *      can resolve but Census's forward parser can't (e.g. new developments).
 *
 * Replaces the deprecated Google Civic Information API (shut down April 2025).
 */

interface GeocodingResult {
  state: string; // USPS abbrev, e.g. "NY"
  /** House district number, or null where one member speaks for the whole state
   *  or territory. A provider that can't tell the district has no result. */
  district: string | null;
}

/** Primary: Geocodio with `fields=cd` appended. */
async function geocodeViaGeocodio(
  address: string,
  congress: number,
): Promise<GeocodingResult | null> {
  const key = process.env.GEOCODIO_API_KEY;
  if (!key) return null;

  try {
    const url =
      `https://api.geocod.io/v1.9/geocode` +
      `?q=${encodeURIComponent(address)}&fields=cd&limit=1&api_key=${key}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;

    const data = (await res.json()) as {
      results?: Array<{
        accuracy?: number;
        accuracy_type?: string;
        address_components?: { state?: string };
        fields?: {
          congressional_districts?: Array<{
            district_number?: number;
            ocd_id?: string;
            congress_number?: string; // "119th"
          }>;
        };
      }>;
    };

    const result = data.results?.[0];
    const state = result?.address_components?.state;
    if (!state) return null;

    // Reject low-confidence matches. Geocodio will happily return a 0.5-accuracy
    // place-level guess for ambiguous inputs like "2-20 Malt Drive, NY, NY" that
    // lands in a completely wrong city — falling through to the Photon→Census
    // fallback usually produces a correct district in those cases.
    if ((result?.accuracy ?? 0) < 0.8) return null;

    const cd = result?.fields?.congressional_districts?.[0];
    if (cd?.district_number == null) return null;
    // Geocodio moves to the next Congress's map by its own clock. Around Jan 3
    // the Census fallback has the right one if this isn't it.
    const mapCongress = parseInt(cd.congress_number ?? "", 10);
    if (mapCongress && mapCongress !== congress) return null;

    // At-large voting seats use district_number 0; non-voting delegate seats
    // (DC, PR, territories) use 98.
    const isAtLarge =
      cd.district_number === 0 ||
      cd.district_number === 98 ||
      (cd.ocd_id?.includes("cd:at-large") ?? false);

    return {
      state,
      district: isAtLarge ? null : String(cd.district_number),
    };
  } catch (error) {
    console.error("Geocodio lookup failed:", error);
    return null;
  }
}

interface CensusDistrict {
  /** The state's FIPS code, then the district: "4837" is TX-37. The district is
   *  "00" in a state with one seat, "98" for a delegate and "ZZ" for water. */
  GEOID: string;
  /** The Congress whose districts the map shows, e.g. "119". */
  CDSESSN: string;
}

/**
 * Ask the Census geocoder which congressional district something is in.
 *
 * Its "Current" map takes on the next Congress's districts months before that
 * Congress convenes: by December 2026 it had the Texas Capitol in TX-10, its
 * district from Jan 3, rather than TX-37. Each answer says which Congress it's
 * for, so when that isn't `congress` we ask again with the map from the year
 * that one began.
 */
async function districtFromCensus(
  search: string,
  congress: number,
): Promise<GeocodingResult | null> {
  const firstYear = getCongressStartDate(congress).getUTCFullYear();

  for (const vintage of ["Current_Current", `ACS${firstYear}_Current`]) {
    const res = await fetch(
      `https://geocoding.geo.census.gov/geocoder/geographies/${search}&benchmark=Public_AR_Current&vintage=${vintage}&layers=54&format=json`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${vintage}`);

    // A search by address nests its answer in the best match. A search by
    // coordinates doesn't.
    const { result } = await res.json();
    const layers: Record<string, CensusDistrict[]> =
      result?.addressMatches?.[0]?.geographies ?? result?.geographies ?? {};
    const layer = Object.keys(layers).find((name) =>
      name.includes("Congressional"),
    );
    const found = layer ? layers[layer][0] : undefined;
    if (!found) return null;
    if (found.CDSESSN !== String(congress)) continue;

    const state = FIPS_TO_STATE[found.GEOID.slice(0, 2)];
    const number = Number(found.GEOID.slice(2));
    if (!state || Number.isNaN(number)) return null;
    const isAtLarge = number === 0 || number === 98;
    return { state, district: isAtLarge ? null : String(number) };
  }

  throw new Error(`no district map for Congress ${congress}`);
}

/** Fallback 1: US Census Bureau onelineaddress geocoder. */
async function geocodeViaCensus(
  address: string,
  congress: number,
): Promise<GeocodingResult | null> {
  try {
    return await districtFromCensus(
      `onelineaddress?address=${encodeURIComponent(address)}`,
      congress,
    );
  } catch (error) {
    console.error("Census geocoding failed:", error);
    return null;
  }
}

/**
 * Fallback 2: Photon forward geocode → Census reverse-by-coords.
 * Handles addresses Census's forward parser rejects (e.g. some LIC hyphenated
 * house numbers) but Photon/OSM can resolve to a rooftop coordinate.
 */
async function geocodeViaPhotonCensusReverse(
  address: string,
  congress: number,
): Promise<GeocodingResult | null> {
  try {
    const params = new URLSearchParams({
      q: address,
      limit: "1",
      lang: "en",
      lat: "39.8",
      lon: "-98.5",
    });
    const photonRes = await fetch(
      `https://photon.komoot.io/api/?${params}&layer=house&layer=street`,
      { signal: AbortSignal.timeout(10_000) },
    );
    if (!photonRes.ok) return null;

    const photonData = (await photonRes.json()) as {
      features?: Array<{
        geometry?: { coordinates?: [number, number] };
        properties?: { countrycode?: string };
      }>;
    };

    const feature = photonData.features?.[0];
    if (feature?.properties?.countrycode?.toLowerCase() !== "us") return null;
    const coords = feature.geometry?.coordinates;
    if (!coords) return null;
    const [lon, lat] = coords;

    return await districtFromCensus(`coordinates?x=${lon}&y=${lat}`, congress);
  } catch (error) {
    console.error("Photon → Census reverse failed:", error);
    return null;
  }
}

async function geocodeAddress(
  address: string,
  congress: number,
): Promise<GeocodingResult | null> {
  return (
    (await geocodeViaGeocodio(address, congress)) ??
    (await geocodeViaCensus(address, congress)) ??
    (await geocodeViaPhotonCensusReverse(address, congress))
  );
}

/**
 * The Congress whose districts to look in: the one our member list is from,
 * which isn't always the one in session. When a Congress convenes, the list is
 * the old one for some hours yet. With the new map it would give people a
 * member who never represented them.
 */
async function congressOfMemberList(): Promise<number> {
  // House terms end with their Congress. Not all of them, because Puerto Rico's
  // resident commissioner serves four years, so go by the date most have.
  const [most] = await prisma.representative.groupBy({
    by: ["termEnd"],
    where: { chamber: "representative", termEnd: { not: null } },
    orderBy: { _count: { termEnd: "desc" } },
    take: 1,
  });
  // The date is stored as midnight UTC. The Congress runs until noon that day.
  return getCurrentCongress(most?.termEnd ?? new Date());
}

// ─────────────────────────────────────────────────────────────────────────
//  In-process geocode cache
//
//  The first provider in the chain (Geocodio) is BILLED, and the district an
//  address is in only changes when new maps take effect with a new Congress,
//  which is why the key carries the map's Congress. Only the place is kept. Who
//  represents it is read from the database every time, so people who leave and
//  arrive show up at once.
//
//  Real users also re-enter the same handful of addresses, so caching the
//  geocode result eliminates almost all repeat billing within a warm Fluid
//  instance. This is a cost optimization for legitimate recurring lookups —
//  abuse (looping *distinct* addresses, every one a cache miss) is bounded by
//  the per-IP rate limit on the routes, not here. Successful results are held
//  far longer than no-match results, which get a short TTL so a transient
//  outage of all three providers isn't pinned as "address not found".
// ─────────────────────────────────────────────────────────────────────────
const GEOCODE_HIT_TTL_MS = 24 * 60 * 60 * 1000;
const GEOCODE_MISS_TTL_MS = 10 * 60 * 1000;
const GEOCODE_CACHE_MAX_ENTRIES = 5000;

const geocodeCache = new Map<
  string,
  { result: GeocodingResult | null; expiresAt: number }
>();

function normalizeAddressKey(address: string): string {
  return address.toLowerCase().trim().replace(/\s+/g, " ");
}

/** geocodeAddress wrapped in the in-process cache. */
async function geocodeAddressCached(
  address: string,
): Promise<GeocodingResult | null> {
  const congress = await congressOfMemberList();
  const key = `${congress} ${normalizeAddressKey(address)}`;
  const now = Date.now();

  const hit = geocodeCache.get(key);
  if (hit && hit.expiresAt > now) return hit.result;
  if (hit) geocodeCache.delete(key);

  const result = await geocodeAddress(address, congress);

  // Bound memory: Map preserves insertion order, so the first key is the
  // oldest. Evict it before inserting when at capacity (simple FIFO).
  if (geocodeCache.size >= GEOCODE_CACHE_MAX_ENTRIES) {
    const oldest = geocodeCache.keys().next().value;
    if (oldest !== undefined) geocodeCache.delete(oldest);
  }
  geocodeCache.set(key, {
    result,
    expiresAt: now + (result ? GEOCODE_HIT_TTL_MS : GEOCODE_MISS_TTL_MS),
  });

  return result;
}

/** USPS state/territory abbreviations keyed by Census FIPS code. */
const FIPS_TO_STATE: Record<string, string> = {
  "01": "AL",
  "02": "AK",
  "04": "AZ",
  "05": "AR",
  "06": "CA",
  "08": "CO",
  "09": "CT",
  "10": "DE",
  "11": "DC",
  "12": "FL",
  "13": "GA",
  "15": "HI",
  "16": "ID",
  "17": "IL",
  "18": "IN",
  "19": "IA",
  "20": "KS",
  "21": "KY",
  "22": "LA",
  "23": "ME",
  "24": "MD",
  "25": "MA",
  "26": "MI",
  "27": "MN",
  "28": "MS",
  "29": "MO",
  "30": "MT",
  "31": "NE",
  "32": "NV",
  "33": "NH",
  "34": "NJ",
  "35": "NM",
  "36": "NY",
  "37": "NC",
  "38": "ND",
  "39": "OH",
  "40": "OK",
  "41": "OR",
  "42": "PA",
  "44": "RI",
  "45": "SC",
  "46": "SD",
  "47": "TN",
  "48": "TX",
  "49": "UT",
  "50": "VT",
  "51": "VA",
  "53": "WA",
  "54": "WV",
  "55": "WI",
  "56": "WY",
  "60": "AS",
  "66": "GU",
  "69": "MP",
  "72": "PR",
  "78": "VI",
};

/**
 * Get representatives for an address from our database.
 *
 * Returns `null` when none of the geocoders can resolve the address — this is
 * a user-input failure (typo, PO box none of the providers know, etc.) and
 * should be surfaced as a 400 by callers, not alerted on as a 500.
 */
export async function getRepresentativesByAddress(address: string) {
  const geo = await geocodeAddressCached(address);
  if (!geo) return null;

  // Only people in office have these two chambers: somebody who has left is a
  // "former_senator" or "former_representative". A seat nobody holds has no
  // entry in the result, and vacantSeats() says which seat that is.
  const senators = await prisma.representative.findMany({
    where: { state: geo.state, chamber: "senator" },
  });

  // Where one member speaks for a whole state or territory, the state is all
  // there is to match on: those rows hold "At Large", or null if they're old.
  const houseReps = await prisma.representative.findMany({
    where: geo.district
      ? {
          state: geo.state,
          district: geo.district,
          chamber: "representative",
        }
      : { state: geo.state, chamber: "representative" },
  });

  const officials = [
    ...senators.map((s) => ({
      name: memberName(s),
      party: s.party,
      bioguideId: s.bioguideId,
      slug: s.slug,
      chamber: "senator",
      photoUrl: s.imageUrl,
      state: s.state,
      district: null,
      firstName: s.firstName,
      lastName: s.lastName,
      imageUrl: s.imageUrl,
      link: s.link,
      phone: s.phone,
      termEnd: s.termEnd,
      id: s.id,
    })),
    ...houseReps.map((r) => ({
      name: memberName(r),
      party: r.party,
      bioguideId: r.bioguideId,
      slug: r.slug,
      chamber: "representative",
      photoUrl: r.imageUrl,
      state: r.state,
      district: r.district,
      firstName: r.firstName,
      lastName: r.lastName,
      imageUrl: r.imageUrl,
      link: r.link,
      phone: r.phone,
      termEnd: r.termEnd,
      id: r.id,
    })),
  ];

  return { officials, state: geo.state, district: geo.district };
}
