import "dotenv/config";
import type { PrismaClient, Representative } from "../generated/prisma/client";
import {
  lastTerm,
  legislatorFiles,
  type Legislator,
} from "../lib/congress-legislators";
import {
  FORMER_CHAMBER,
  isFormerMember,
  SITTING_CHAMBERS,
  type Seat,
} from "../lib/member-status";
import { createStandalonePrisma } from "../lib/prisma-standalone";
import { congressGovMemberUrl, nameToSlug } from "../lib/slug";

const prisma = createStandalonePrisma();

// The House has 441 members, counting the six without a vote on the floor, and
// the Senate 100, and rarely more than a handful of seats are empty. A file
// with fewer people than this was cut short, or published halfway through a
// change of Congress.
const MIN_REPRESENTATIVES = 400;
const MIN_SENATORS = 90;

/**
 * Normalize a member's district number for storage.
 *
 * The source (congress-legislators, as GovTrack before it) represents
 * at-large seats (single-district states like SD, VT,
 * WY, AK, DE, ND) as `0`, which the old `role.district ? ... : null`
 * check silently coerced to null — leaving us unable to match those reps
 * by district and giving civic-lookup a false "delegate" fingerprint.
 *
 * Returns:
 *   - null for senators and non-representative roles (no district concept)
 *   - "At Large" for the numeric-zero at-large encoding
 *   - the number as a string otherwise (e.g. "14")
 */
export function normalizeDistrict(
  district: number | string | null | undefined,
  chamber: string,
): string | null {
  if (chamber !== "representative") return null;
  if (district == null) return null;
  if (typeof district === "number") {
    if (district === 0) return "At Large";
    return String(district);
  }
  const trimmed = district.trim();
  if (trimmed === "" || trimmed === "0") return "At Large";
  return trimmed;
}

/**
 * What a member is called besides their first and last name.
 *
 * What they go by is the entry's nickname for some ("Bernie" Sanders). Others
 * have it after their first name ("James (Jim)" Moylan) or in its place ("Jim"
 * Justice, whom the Senate lists as James C. Justice).
 */
function otherNames({ first, nickname, official_full }: Legislator["name"]) {
  const bracketed = first.match(/\((.+)\)/)?.[1];
  const listedAs = official_full?.split(" ")[0] ?? first;
  // The House lists "C." Franklin as Scott, and nobody goes by an initial.
  const isShortForm = first.length < listedAs.length && !first.endsWith(".");
  return {
    nickname: nickname ?? bracketed ?? (isShortForm ? first : null),
    officialName: official_full ?? null,
  };
}

/**
 * A member's columns, from their entry in the legislators files. The slug
 * isn't one of them: it's chosen once, on create, and never rewritten.
 */
export function memberFields(legislator: Legislator) {
  const bioguideId = legislator.id?.bioguide;
  const term = lastTerm(legislator);
  if (!bioguideId || !term) {
    console.warn(
      `Skipping legislator without bioguide id or term: ${legislator.name?.first} ${legislator.name?.last}`,
    );
    return null;
  }
  const { first, last } = legislator.name;
  // Delegates and the resident commissioner are "rep" terms too, and are
  // stored as representatives — same as the GovTrack era.
  const chamber: Seat = term.type === "sen" ? "senator" : "representative";
  return {
    bioguideId,
    firstName: first,
    lastName: last,
    ...otherNames(legislator.name),
    state: term.state,
    district: normalizeDistrict(term.district, chamber),
    party: term.party,
    chamber,
    imageUrl: `https://bioguide.congress.gov/bioguide/photo/${bioguideId[0]}/${bioguideId}.jpg`,
    link: congressGovMemberUrl(bioguideId, first, last),
    phone: term.phone ?? null,
    termEnd: term.end ? new Date(term.end) : null,
  };
}

type MemberFields = NonNullable<ReturnType<typeof memberFields>>;

/**
 * Pick a slug for a brand-new representative that won't trip the unique `slug`
 * constraint. Mirrors backfill-rep-slugs.ts: start from the name-based slug,
 * and when a *different* member already holds it (two same-named reps — e.g.
 * the two Rep. Mike Rogers), disambiguate by state, then by bioguideId as a
 * last resort. Slug is create-only — we never re-slug an existing member — so
 * this runs only on the rare new-member path, where the extra lookups are
 * cheap.
 */
async function resolveSlugForCreate(
  db: PrismaClient,
  { firstName, lastName, state, bioguideId }: MemberFields,
): Promise<string> {
  const base = nameToSlug(firstName, lastName);
  const candidates = [
    base,
    `${base}-${state.toLowerCase()}`,
    `${base}-${state.toLowerCase()}-${bioguideId.toLowerCase()}`,
  ];
  for (const slug of candidates) {
    const existing = await db.representative.findUnique({
      where: { slug },
      select: { id: true },
    });
    if (!existing) return slug;
  }
  // Every candidate is taken (vanishingly unlikely). Return the most-specific
  // one anyway; if even that collides, the create fails and says so.
  return candidates[candidates.length - 1];
}

/**
 * Store a member we don't hold and return the row's id. fetch-votes uses this
 * too, for a voter the roster job hasn't stored: somebody sworn in since its
 * last run, or who had already left when we began keeping members.
 */
export async function createMember(
  db: PrismaClient,
  member: MemberFields,
  sitting: boolean,
): Promise<number> {
  await db.representative.createMany({
    data: {
      ...member,
      chamber: sitting ? member.chamber : FORMER_CHAMBER[member.chamber],
      slug: await resolveSlugForCreate(db, member),
    },
    // The two jobs can share a tick, so the other one may have got here first.
    // An upsert wouldn't do: Prisma runs it as a read and then an insert.
    skipDuplicates: true,
  });
  const { id } = await db.representative.findUniqueOrThrow({
    where: { bioguideId: member.bioguideId },
    select: { id: true },
  });
  return id;
}

/** The columns whose value in the file differs from the stored row's. */
function changedColumns(
  row: Representative,
  member: MemberFields,
): Partial<MemberFields> {
  // The number belongs to the office. Somebody who moved to the other chamber,
  // or came back, doesn't keep the old one; otherwise a number missing from the
  // file leaves the stored one alone.
  const phone =
    member.phone ?? (row.chamber === member.chamber ? row.phone : null);
  return Object.fromEntries(
    Object.entries({ ...member, phone }).filter(
      ([column, value]) =>
        value?.valueOf() !== row[column as keyof MemberFields]?.valueOf(),
    ),
  ) as Partial<MemberFields>;
}

/**
 * Make the Representative table match the roster file: add who is new, update
 * who changed, and mark as former whoever is no longer in it. Their row stays,
 * because their votes hang off it.
 *
 * The file alone says who is sitting, never a term's end date. Every House term
 * ends at noon on Jan 3 and the file follows some hours later (03:21 UTC on
 * Jan 4 in 2025), and in between nobody should disappear.
 *
 * Only what changed is written: bytes sent to the database count against a
 * small free allowance, and on most days nothing has.
 */
export async function fetchRepresentativesFunction() {
  try {
    const files = legislatorFiles();
    const members = (await files.current()).flatMap(
      (l) => memberFields(l) ?? [],
    );
    const senators = members.filter((m) => m.chamber === "senator").length;
    const representatives = members.length - senators;
    if (representatives < MIN_REPRESENTATIVES || senators < MIN_SENATORS) {
      throw new Error(
        `fetch-representatives: the roster file lists only ${representatives} representatives and ${senators} senators, so nothing was changed`,
      );
    }

    const rows = await prisma.representative.findMany();
    const rowByBioguide = new Map(rows.map((r) => [r.bioguideId, r]));
    const counts = { created: 0, updated: 0, retired: 0 };
    const failed: string[] = [];
    // One bad row mustn't stop the rest. It fails the run at the end instead.
    const write = async (
      kind: keyof typeof counts,
      who: { bioguideId: string; firstName: string; lastName: string },
      query: () => Promise<unknown>,
    ) => {
      const name = `${who.firstName} ${who.lastName} (${who.bioguideId})`;
      try {
        await query();
        counts[kind]++;
        console.log(`Representatives: ${kind} ${name}`);
      } catch (error: unknown) {
        console.error(
          `Representatives: ${name} not ${kind}:`,
          error instanceof Error ? error.message : error,
        );
        failed.push(name);
      }
    };

    const inFile = new Set(members.map((m) => m.bioguideId));
    const leaving = rows.flatMap((row) => {
      const seat = SITTING_CHAMBERS.find((s) => s === row.chamber);
      return seat && !inFile.has(row.bioguideId) ? [{ row, seat }] : [];
    });
    // Some left before we kept these names. Everyone who has gone since late 2012
    // has an official one in the file of former members, so one read settles it.
    const unnamed = rows.some(
      (row) => isFormerMember(row.chamber) && !row.officialName,
    );
    // Whoever leaves goes first, so that no seat has two members. The file is
    // read before anything is written: if it can't be, nothing has changed.
    const former =
      leaving.length > 0 || unnamed ? await files.historical() : [];
    for (const { row, seat } of leaving) {
      const entry = former.find((l) => l.id?.bioguide === row.bioguideId);
      const end = entry && lastTerm(entry)?.end;
      await write("retired", row, () =>
        prisma.representative.update({
          where: { id: row.id },
          data: {
            chamber: FORMER_CHAMBER[seat],
            // The stored date is when the term was due to end. If the file
            // can't give the real one, it's better to have none.
            termEnd: end ? new Date(end) : null,
            // They may leave before a run has saved these.
            ...(entry && otherNames(entry.name)),
          },
        }),
      );
    }
    // Then those who had left already.
    for (const { id, name } of former) {
      const row = rowByBioguide.get(id?.bioguide);
      if (!row || !isFormerMember(row.chamber)) continue;
      const names = otherNames(name);
      if (
        row.nickname === names.nickname &&
        row.officialName === names.officialName
      ) {
        continue;
      }
      await write("updated", row, () =>
        prisma.representative.update({ where: { id: row.id }, data: names }),
      );
    }

    for (const member of members) {
      const row = rowByBioguide.get(member.bioguideId);
      if (!row) {
        await write("created", member, () =>
          createMember(prisma, member, true),
        );
        continue;
      }
      const data = changedColumns(row, member);
      if (Object.keys(data).length === 0) continue;
      await write("updated", member, () =>
        prisma.representative.update({ where: { id: row.id }, data }),
      );
    }

    if (failed.length > 0) {
      throw new Error(
        `fetch-representatives: couldn't write ${failed.length} members: ${failed.join(", ")}`,
      );
    }
    console.log(
      `Representatives: ${members.length} in office; ${counts.created} created, ${counts.updated} updated, ${counts.retired} retired.`,
    );
    return { members: members.length, ...counts };
  } catch (error: unknown) {
    // Log and re-throw so the cron route surfaces a 500 + reportError instead
    // of laundering the failure into a green {ok:true}.
    console.error(
      "Error fetching representatives:",
      error instanceof Error ? error.message : error,
    );
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  fetchRepresentativesFunction();
}
