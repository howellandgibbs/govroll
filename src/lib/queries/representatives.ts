import "server-only";
import { isSittingMember, SITTING_CHAMBERS } from "@/lib/member-status";
import { prisma } from "@/lib/prisma";
import { expandQueryVariants } from "@/lib/representative-name-aliases";
import type { RepresentativeInfo } from "@/types";

export interface RepSearchResult extends RepresentativeInfo {
  /**
   * Match tier — lets the UI surface a "matched on bioguide" or
   * "matched on full name" hint if we ever want it. Cheap byproduct of
   * the ranking CASE in the SQL; not currently rendered.
   */
  matchTier: number;
}

/**
 * Tiny full-name search across the Representative table. The full set is
 * ~540 rows so a sequential scan is faster than maintaining a tsvector,
 * and LIKE covers the realistic queries: a last name ("Schumer"), a
 * first+last ("Chuck Schumer"), or a bioguide id ("S000148"). Trigram is
 * intentionally NOT used here — adding typo tolerance to a 540-row table
 * buys little but slows the rank predicate enough to be worth deferring
 * until the demand is real.
 *
 * A member is found by any of their names (legal, nickname, official), typed
 * with or without its accents. Each word is looked for by itself, so that
 * "Val Hoyle" finds Val T. Hoyle, and "Chris Coons" Christopher.
 *
 * That leaves short forms which aren't part of the long one ("Andy" for
 * Andrew) and which the roster doesn't record, and handles like "AOC". Those
 * come from query expansion (see representative-name-aliases.ts): "Andy Ogles"
 * also runs as "andrew ogles". Each variant is a cheap scan of 540 rows.
 *
 * People who have left are found too, after everybody in office.
 */
export async function searchRepresentatives(
  query: string,
  limit = 5,
): Promise<RepSearchResult[]> {
  const typed = query
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, ""); // accents
  if (typed.length < 2) return [];

  const variants = expandQueryVariants(typed);
  const variantResults = await Promise.all(
    variants.map((v) => runVariantQuery(v, limit)),
  );

  // Merge across variants, keep the lowest matchTier per rep so the
  // canonical-name hit ("bernard sanders") doesn't get pushed below the
  // raw-typed hit ("bernie sanders") just because it came from a later
  // variant in the list. Sort + cap once at the end.
  const byId = new Map<number, RepSearchResult>();
  for (const list of variantResults) {
    for (const r of list) {
      const prev = byId.get(r.id);
      if (!prev || r.matchTier < prev.matchTier) byId.set(r.id, r);
    }
  }
  return Array.from(byId.values())
    .sort((a, b) => {
      const aSits = isSittingMember(a.chamber);
      if (aSits !== isSittingMember(b.chamber)) return aSits ? -1 : 1;
      if (a.matchTier !== b.matchTier) return a.matchTier - b.matchTier;
      if (a.lastName !== b.lastName)
        return a.lastName.localeCompare(b.lastName);
      return a.firstName.localeCompare(b.firstName);
    })
    .slice(0, limit);
}

/** `term` is in lower case and has no accents. */
async function runVariantQuery(
  term: string,
  limit: number,
): Promise<RepSearchResult[]> {
  const words = term.split(/\s+/).map((word) => `%${word}%`);
  // `names` is every name of a member's, folded like the term, each after a
  // bar: "|hoyle|valerie hoyle|val t. hoyle". The last name comes first, since
  // starting with the term is the best match there is.
  const rows = await prisma.$queryRaw<RawRepRow[]>`
    SELECT
      id,
      "bioguideId",
      slug,
      "firstName",
      "lastName",
      nickname,
      "officialName",
      state,
      district,
      party,
      chamber,
      "imageUrl",
      link,
      phone,
      CASE
        WHEN names LIKE ${`|${term}%`} THEN 0
        WHEN names LIKE ${`%|${term}%`} THEN 1
        WHEN "bioguideId" ILIKE ${`${term}%`} THEN 2
        ELSE 3
      END AS "matchTier"
    FROM "Representative"
    CROSS JOIN LATERAL (
      SELECT lower(regexp_replace(
        normalize(
          '|' || concat_ws(
            '|',
            "lastName",
            "firstName" || ' ' || "lastName",
            nickname || ' ' || "lastName",
            "officialName"
          ),
          NFD
        ),
        '[\\u0300-\\u036f]', '', 'g'
      )) AS names
    ) AS folded
    WHERE
      names LIKE ALL(${words}::text[])
      OR "bioguideId" ILIKE ${`${term}%`}
    ORDER BY
      chamber = ANY(${SITTING_CHAMBERS}::text[]) DESC,
      "matchTier" ASC,
      "lastName" ASC,
      "firstName" ASC
    LIMIT ${limit}
  `;

  return rows.map((r) => ({
    id: r.id,
    bioguideId: r.bioguideId,
    slug: r.slug,
    firstName: r.firstName,
    lastName: r.lastName,
    nickname: r.nickname,
    officialName: r.officialName,
    state: r.state,
    district: r.district,
    party: r.party,
    chamber: r.chamber,
    imageUrl: r.imageUrl,
    link: r.link,
    phone: r.phone,
    matchTier: Number(r.matchTier),
  }));
}

interface RawRepRow {
  id: number;
  bioguideId: string;
  slug: string | null;
  firstName: string;
  lastName: string;
  nickname: string | null;
  officialName: string | null;
  state: string;
  district: string | null;
  party: string;
  chamber: string;
  imageUrl: string | null;
  link: string | null;
  phone: string | null;
  matchTier: number | bigint;
}
