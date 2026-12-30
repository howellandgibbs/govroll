import { beforeEach, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { GET } from "@/app/api/cron/fetch-representatives/route";
import type { Legislator } from "@/lib/congress-legislators";
import { createMember, memberFields } from "@/scripts/fetch-representatives";
import { server } from "../msw-server";
import { getTestPrisma } from "../db";
import { invokeCron } from "../invoke";
import {
  DARLINE_GRAHAM,
  HERN,
  legislator,
  LINDSEY_GRAHAM,
  serveLegislators,
  TEDFORD,
} from "../legislators";

/** Enough members for a believable roster file, whoever else a test adds. */
const EVERYONE_ELSE: Legislator[] = [
  ...Array.from({ length: 430 }, (_, i) =>
    legislator({
      bioguide: `X${String(i).padStart(6, "0")}`,
      first: "Other",
      last: `Member${i}`,
      type: "rep",
      state: "TX",
      district: i + 1,
      phone: `202-225-${1000 + i}`,
    }),
  ),
  ...Array.from({ length: 97 }, (_, i) =>
    legislator({
      bioguide: `Y${String(i).padStart(6, "0")}`,
      first: "Other",
      last: `Senator${i}`,
      type: "sen",
      state: "TX",
      phone: `202-224-${1000 + i}`,
    }),
  ),
];

type StoredMember = NonNullable<ReturnType<typeof memberFields>>;

/** Store somebody as the job would have, apart from `overrides`. */
async function store(
  person: Legislator,
  overrides: Partial<Omit<StoredMember, "chamber">> & {
    chamber?: string;
    slug?: string;
  } = {},
) {
  return getTestPrisma().representative.create({
    data: {
      ...memberFields(person)!,
      slug: person.id.bioguide.toLowerCase(),
      ...overrides,
    },
  });
}

function stored(person: Legislator) {
  return getTestPrisma().representative.findUnique({
    where: { bioguideId: person.id.bioguide },
  });
}

/** Postgres gives a row a new xmin each time it's written. */
async function rowVersions(): Promise<Map<string, string>> {
  const rows = await getTestPrisma().$queryRaw<
    { bioguideId: string; xmin: string }[]
  >`SELECT "bioguideId", xmin::text FROM "Representative"`;
  return new Map(rows.map((r) => [r.bioguideId, r.xmin]));
}

describe("GET /api/cron/fetch-representatives", () => {
  beforeEach(async () => {
    await getTestPrisma().representative.createMany({
      data: EVERYONE_ELSE.map((person) => ({
        ...memberFields(person)!,
        slug: person.id.bioguide.toLowerCase(),
      })),
    });
  });

  it("rejects missing auth", async () => {
    const res = await invokeCron(GET, { auth: null });
    expect(res.status).toBe(401);
  });

  it("adds members from the congress-legislators roster", async () => {
    const pelosi = legislator({
      bioguide: "P000197",
      first: "Nancy",
      last: "Pelosi",
      type: "rep",
      state: "CA",
      district: 11,
      party: "Democrat",
      phone: "202-225-4965",
    });
    const sanders = legislator({
      bioguide: "S000033",
      first: "Bernard",
      last: "Sanders",
      type: "sen",
      state: "VT",
      party: "Independent",
      end: "2031-01-03",
    });
    const norton = legislator({
      bioguide: "N000147",
      first: "Eleanor",
      last: "Norton",
      type: "rep",
      state: "DC",
      district: 0,
      party: "Democrat",
    });
    serveLegislators({ current: [pelosi, sanders, norton, ...EVERYONE_ELSE] });

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      members: 530,
      created: 3,
      updated: 0,
      retired: 0,
    });

    const row = await stored(pelosi);
    expect(row).toMatchObject({
      slug: "nancy-pelosi",
      lastName: "Pelosi",
      party: "Democrat",
      chamber: "representative",
      state: "CA",
      district: "11",
      phone: "202-225-4965",
      link: "https://www.congress.gov/member/nancy-pelosi/P000197",
    });
    expect(row?.termEnd?.toISOString()).toBe("2027-01-03T00:00:00.000Z");

    const senator = await stored(sanders);
    expect(senator).toMatchObject({
      chamber: "senator",
      party: "Independent",
      district: null,
      phone: null,
    });
    expect(senator?.termEnd?.toISOString()).toBe("2031-01-03T00:00:00.000Z");

    // Delegates are "rep" terms with district 0, stored as at-large
    // representatives (GovTrack-era shape).
    expect(await stored(norton)).toMatchObject({
      chamber: "representative",
      district: "At Large",
      link: "https://www.congress.gov/member/eleanor-norton/N000147",
    });
  });

  it("updates what changed but keeps the slug", async () => {
    const sanders = legislator({
      bioguide: "S000033",
      first: "Bernard",
      last: "Sanders",
      type: "sen",
      state: "VT",
      party: "Independent",
    });
    await store(sanders, {
      slug: "bernie-sanders",
      party: "Democrat",
      link: "https://www.govtrack.us/congress/members/bernard_sanders/400357",
    });
    serveLegislators({ current: [sanders, ...EVERYONE_ELSE] });

    expect((await invokeCron(GET)).status).toBe(200);
    expect(await stored(sanders)).toMatchObject({
      party: "Independent",
      slug: "bernie-sanders",
      link: "https://www.congress.gov/member/bernard-sanders/S000033",
    });
  });

  it("saves what members go by, and their name as Congress lists it", async () => {
    const seat = { type: "rep", state: "TX" } as const;
    const padilla = legislator({
      bioguide: "P000145",
      first: "Alejandro",
      last: "Padilla",
      nickname: "Alex",
      official: "Alex Padilla",
      type: "sen",
      state: "CA",
    });
    const collins = legislator({
      bioguide: "C001035",
      first: "Susan",
      last: "Collins",
      official: "Susan M. Collins",
      type: "sen",
      state: "ME",
    });
    // Three whose first name in the file is, has or lacks the short one.
    const crane = legislator({
      bioguide: "C001132",
      first: "Eli",
      last: "Crane",
      official: "Elijah Crane",
      ...seat,
    });
    const moylan = legislator({
      bioguide: "M001219",
      first: "James (Jim)",
      last: "Moylan",
      official: "James C. Moylan",
      ...seat,
    });
    const franklin = legislator({
      bioguide: "F000472",
      first: "C.",
      last: "Franklin",
      official: "Scott Franklin",
      ...seat,
    });
    // Everybody but Franklin was stored before we kept these names.
    const before = { nickname: null, officialName: null };
    await store(padilla, { ...before, slug: "alejandro-padilla" });
    for (const person of [collins, crane, moylan]) await store(person, before);
    serveLegislators({
      current: [padilla, collins, crane, moylan, franklin, ...EVERYONE_ELSE],
    });

    expect(await (await invokeCron(GET)).json()).toMatchObject({
      created: 1,
      updated: 4,
    });
    expect(await stored(padilla)).toMatchObject({
      firstName: "Alejandro",
      nickname: "Alex",
      officialName: "Alex Padilla",
      slug: "alejandro-padilla",
    });
    expect(await stored(collins)).toMatchObject({
      nickname: null,
      officialName: "Susan M. Collins",
    });
    expect(await stored(crane)).toMatchObject({
      nickname: "Eli",
      officialName: "Elijah Crane",
    });
    expect(await stored(moylan)).toMatchObject({
      nickname: "Jim",
      officialName: "James C. Moylan",
    });
    expect(await stored(franklin)).toMatchObject({
      nickname: null,
      officialName: "Scott Franklin",
      slug: "c-franklin",
    });
    expect(await (await invokeCron(GET)).json()).toMatchObject({ updated: 0 });
  });

  it("names those who left before we kept these names, in one read of the file", async () => {
    const casey = legislator({
      bioguide: "C001070",
      first: "Robert",
      last: "Casey",
      nickname: "Bob",
      official: "Robert P. Casey, Jr.",
      type: "sen",
      state: "PA",
      end: "2025-01-03",
    });
    const before = await store(casey, {
      chamber: "former_senator",
      nickname: null,
      officialName: null,
    });
    const downloads = serveLegislators({
      current: EVERYONE_ELSE,
      historical: [casey, LINDSEY_GRAHAM],
    });

    // Nobody leaves in this run.
    expect(await (await invokeCron(GET)).json()).toMatchObject({
      updated: 1,
      retired: 0,
    });
    expect(await stored(casey)).toEqual({
      ...before,
      nickname: "Bob",
      officialName: "Robert P. Casey, Jr.",
    });

    expect(await (await invokeCron(GET)).json()).toMatchObject({ updated: 0 });
    expect(downloads).toEqual(["current", "historical", "current"]);
  });

  it("names somebody who leaves before a run has named them", async () => {
    // As after a Jan 3, when the first roster we read is the new Congress's.
    const gonzales = legislator({
      bioguide: "G000594",
      first: "Ernest",
      last: "Gonzales",
      nickname: "Tony",
      official: "Tony Gonzales",
      type: "rep",
      state: "TX",
      district: 23,
      end: "2026-04-14",
    });
    await store(gonzales, { nickname: null, officialName: null });
    serveLegislators({ current: EVERYONE_ELSE, historical: [gonzales] });

    expect(await (await invokeCron(GET)).json()).toMatchObject({
      updated: 0,
      retired: 1,
    });
    expect(await stored(gonzales)).toMatchObject({
      chamber: "former_representative",
      nickname: "Tony",
      officialName: "Tony Gonzales",
    });
  });

  it("marks whoever has left as former, from the day they left, and keeps the rest of their row", async () => {
    // David Scott left in April 2026 and Lindsey Graham in July. At the end of
    // the year both were still listed as sitting members.
    const scott = legislator({
      bioguide: "S001157",
      first: "David",
      last: "Scott",
      official: "David Scott",
      type: "rep",
      state: "GA",
      district: 13,
      party: "Democrat",
      end: "2026-04-21",
      phone: "202-225-2939",
    });
    const vance = legislator({
      bioguide: "V000137",
      lis: "S421",
      first: "James David",
      last: "Vance",
      nickname: "J.D.",
      official: "J.D. Vance",
      type: "sen",
      state: "OH",
      end: "2025-01-09",
    });
    const termEnd = new Date("2027-01-03");
    await store(scott, { slug: "david-scott", termEnd });
    await store(LINDSEY_GRAHAM, { slug: "lindsey-graham", termEnd });
    const vanceRow = await store(vance, {
      chamber: "vice president",
      state: "",
      termEnd,
    });
    const files = {
      current: [DARLINE_GRAHAM, ...EVERYONE_ELSE],
      historical: [scott, LINDSEY_GRAHAM, vance],
    };
    const downloads = serveLegislators(files);

    const res = await invokeCron(GET);
    expect(await res.json()).toMatchObject({
      ok: true,
      created: 1,
      updated: 0,
      retired: 2,
    });
    expect(await stored(scott)).toMatchObject({
      chamber: "former_representative",
      termEnd: new Date("2026-04-21"),
      slug: "david-scott",
      state: "GA",
      district: "13",
      party: "Democrat",
    });
    expect(await stored(LINDSEY_GRAHAM)).toMatchObject({
      chamber: "former_senator",
      termEnd: new Date("2026-07-11"),
      slug: "lindsey-graham",
      state: "SC",
      party: "Republican",
    });
    expect(await stored(DARLINE_GRAHAM)).toMatchObject({ chamber: "senator" });
    // Stored as "vice president" since he left the Senate: neither sitting nor
    // ours to change.
    expect(await stored(vance)).toEqual(vanceRow);

    // The 13.5 MB file is needed only for the day somebody left.
    expect(downloads).toEqual(["current", "historical"]);
    expect(await (await invokeCron(GET)).json()).toMatchObject({ retired: 0 });
    expect(downloads).toEqual(["current", "historical", "current"]);
  });

  it("seats somebody who comes back, without their old office's number", async () => {
    // Sherrod Brown lost his seat in January 2025 and returned in December
    // 2026, when the file had no number for him yet.
    const brown = legislator({
      bioguide: "B000944",
      lis: "S307",
      first: "Sherrod",
      last: "Brown",
      type: "sen",
      state: "OH",
      party: "Democrat",
      start: "2026-12-15",
      end: "2029-01-03",
    });
    await store(brown, {
      chamber: "former_senator",
      termEnd: new Date("2025-01-03"),
      phone: "202-224-2315",
    });
    serveLegislators({ current: [brown, ...EVERYONE_ELSE] });

    expect((await invokeCron(GET)).status).toBe(200);
    expect(await stored(brown)).toMatchObject({
      chamber: "senator",
      termEnd: new Date("2029-01-03"),
      phone: null,
    });
  });

  it("gives everyone the number of the office they hold now", async () => {
    // Hern moved from the House to the Senate. Tedford has his old office and
    // its number, and had none stored.
    await store(HERN, {
      chamber: "representative",
      district: "1",
      phone: "202-225-2211",
      slug: "kevin-hern",
    });
    await store(TEDFORD, { phone: null });
    // Another who moved, before the file has a number for the new office.
    const moore = legislator({
      bioguide: "M001212",
      first: "Barry",
      last: "Moore",
      type: "sen",
      state: "AL",
    });
    await store(moore, {
      chamber: "representative",
      district: "1",
      phone: "202-225-4931",
    });
    // Nobody's number is replaced with nothing while they stay where they are.
    const unlisted = legislator({
      bioguide: "R000579",
      first: "Patrick",
      last: "Ryan",
      type: "rep",
      state: "NY",
      district: 18,
    });
    await store(unlisted, { phone: "202-225-5614" });
    serveLegislators({
      current: [HERN, TEDFORD, moore, unlisted, ...EVERYONE_ELSE],
    });

    expect(await (await invokeCron(GET)).json()).toMatchObject({ updated: 3 });
    expect(await stored(HERN)).toMatchObject({
      chamber: "senator",
      district: null,
      phone: "202-224-4721",
      slug: "kevin-hern",
    });
    expect((await stored(TEDFORD))?.phone).toBe("202-225-2211");
    expect(await stored(moore)).toMatchObject({
      chamber: "senator",
      phone: null,
    });
    expect((await stored(unlisted))?.phone).toBe("202-225-5614");
  });

  it("writes only the rows that changed", async () => {
    // Bytes sent to the database count against a small free allowance.
    const [changed, ...same] = EVERYONE_ELSE;
    const before = await rowVersions();
    serveLegislators({
      current: [
        { ...changed, terms: [{ ...changed.terms[0], party: "Independent" }] },
        ...same,
      ],
    });

    expect((await invokeCron(GET)).status).toBe(200);
    const after = await rowVersions();
    expect(
      [...after].filter(([id, version]) => version !== before.get(id)),
    ).toHaveLength(1);
    expect((await stored(changed))?.party).toBe("Independent");
  });

  it.each([
    ["representatives", EVERYONE_ELSE.slice(31)],
    ["senators", EVERYONE_ELSE.slice(0, -8)],
  ])(
    "changes nothing and fails when the file is short of %s",
    async (_, current) => {
      const before = await rowVersions();
      serveLegislators({ current, historical: EVERYONE_ELSE });

      const res = await invokeCron(GET);
      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(await rowVersions()).toEqual(before);
    },
  );

  it("changes nothing when it can't read the file of former members", async () => {
    // Half of the change would seat Tedford beside the member he replaced.
    const hern = await store(HERN, {
      chamber: "representative",
      district: "1",
    });
    serveLegislators({ current: [TEDFORD, ...EVERYONE_ELSE] });
    server.use(
      http.get(
        "https://unitedstates.github.io/congress-legislators/legislators-historical.json",
        () => new HttpResponse(null, { status: 404 }),
      ),
    );
    const before = await rowVersions();

    expect((await invokeCron(GET)).status).toBe(500);
    expect(await rowVersions()).toEqual(before);

    serveLegislators({ current: [TEDFORD, ...EVERYONE_ELSE] });
    expect((await invokeCron(GET)).status).toBe(200);
    expect(await stored(TEDFORD)).toMatchObject({ chamber: "representative" });
    expect(await stored(HERN)).toEqual({
      ...hern,
      chamber: "former_representative",
      termEnd: null,
    });
  });

  it("stores everyone else when one row can't be written, then fails the run", async () => {
    const broken = legislator({
      bioguide: "Z000001",
      first: "No",
      last: "State",
      type: "rep",
      state: null as unknown as string,
    });
    serveLegislators({ current: [broken, TEDFORD, ...EVERYONE_ELSE] });

    expect((await invokeCron(GET)).status).toBe(500);
    expect(await stored(broken)).toBeNull();
    expect(await stored(TEDFORD)).not.toBeNull();
  });

  it("returns 500 when the roster source is down", async () => {
    server.use(
      http.get(
        "https://unitedstates.github.io/congress-legislators/*",
        () => new HttpResponse(null, { status: 500 }),
      ),
    );
    const res = await invokeCron(GET);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });

  it("gives two members of the same name slugs of their own", async () => {
    // There really are two Rep. Mike Rogers (AL-03 and MI-08).
    const rogers = (bioguide: string, state: string, district: number) =>
      legislator({
        bioguide,
        first: "Mike",
        last: "Rogers",
        type: "rep",
        state,
        district,
      });
    const people = [rogers("R000575", "AL", 3), rogers("R000585", "MI", 8)];
    serveLegislators({ current: [...people, ...EVERYONE_ELSE] });

    expect((await invokeCron(GET)).status).toBe(200);
    const slugs = await Promise.all(
      people.map(async (p) => (await stored(p))?.slug),
    );
    expect(slugs).toEqual(["mike-rogers", "mike-rogers-mi"]);
  });

  it("adds a member once when fetch-votes adds them at the same moment", async () => {
    // Likely on the evening of a Jan 3, when both jobs meet the new members.
    const members = [TEDFORD, HERN, DARLINE_GRAHAM].map(
      (p) => memberFields(p)!,
    );
    const add = (member: StoredMember) =>
      createMember(getTestPrisma(), member, true);
    for (const member of members) {
      const [first, second] = await Promise.all([add(member), add(member)]);
      expect(second).toBe(first);
    }
    expect((await stored(TEDFORD))?.slug).toBe("mark-tedford");
  });
});
