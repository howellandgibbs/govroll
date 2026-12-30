import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { getRepresentativesByAddress } from "@/lib/civic-api";
import { vacantSeats } from "@/lib/representative-utils";
import { getTestPrisma } from "./db";
import { server } from "./msw-server";

const CENSUS = "https://geocoding.geo.census.gov/geocoder/geographies";

/** Which district each of the geocoder's maps puts an address in, as the state's
 *  FIPS code and the district. The ones here are its answers from Dec 28 2026. */
interface CensusMaps {
  state: string;
  /** The "Current" map, already the 120th Congress's. */
  next: string;
  /** The map from 2025, when the 119th began. */
  now?: string;
}

const TEXAS_CAPITOL: CensusMaps = { state: "TX", next: "4810", now: "4837" };

/** One district as the geocoder describes it. */
function layerFor(GEOID: string, CDSESSN: string) {
  const number = GEOID.slice(2);
  const atLarge = { "00": "Congressional", "98": "Delegate" }[number];
  return {
    [`${CDSESSN}th Congressional Districts`]: [
      {
        GEOID,
        CDSESSN,
        STATE: GEOID.slice(0, 2),
        BASENAME: atLarge
          ? `${atLarge} District (at Large)`
          : String(Number(number)),
        ...(CDSESSN === "120" && { CD120: number }),
      },
    ],
  };
}

const CONGRESS_OF_MAP: Record<string, [keyof CensusMaps, string]> = {
  Current_Current: ["next", "120"],
  ACS2025_Current: ["now", "119"],
};

let asked: string[] = [];

/** Answer address searches from `places`, and note which maps were asked for. */
function censusKnows(places: Record<string, CensusMaps>) {
  server.use(
    http.get(`${CENSUS}/onelineaddress`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      const vintage = query.get("vintage")!;
      asked.push(vintage);
      const [map, congress] = CONGRESS_OF_MAP[vintage];
      const place = places[query.get("address")!];
      const district = place?.[map];
      return HttpResponse.json({
        result: {
          addressMatches: district
            ? [
                {
                  addressComponents: { state: place.state },
                  geographies: layerFor(district, congress),
                },
              ]
            : [],
        },
      });
    }),
    http.get("https://photon.komoot.io/api/", () =>
      HttpResponse.json({ features: [] }),
    ),
  );
}

let seq = 0;
async function member(
  name: string,
  chamber: string,
  state: string,
  district: string | null = null,
) {
  seq += 1;
  const [firstName, ...rest] = name.split(" ");
  await getTestPrisma().representative.create({
    data: {
      bioguideId: `T${String(seq).padStart(6, "0")}`,
      firstName,
      lastName: rest.join(" "),
      state,
      district,
      party: "Independent",
      chamber,
    },
  });
}

/** The day a House member's term ends says which Congress the list is from. */
async function houseTermsEnd(day: string) {
  await getTestPrisma().representative.updateMany({
    where: { chamber: "representative", state: { not: "PR" } },
    data: { termEnd: new Date(day) },
  });
}

async function lookUp(address: string) {
  const data = await getRepresentativesByAddress(address);
  if (!data) return null;
  return {
    names: data.officials.map((o) => o.name).sort(),
    vacant: vacantSeats(data.state, data.district, data.officials).map(
      (s) => `${s.chamber} ${s.state}${s.district ? `-${s.district}` : ""}`,
    ),
  };
}

/** Only the clock is faked: the database and the requests need real timers. */
function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });
}

describe("getRepresentativesByAddress", () => {
  beforeEach(() => {
    asked = [];
    delete process.env.GEOCODIO_API_KEY;
    setNow("2026-12-28T17:00:00Z");
  });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.GEOCODIO_API_KEY;
  });

  it("uses the map of the Congress our member list is from", async () => {
    const address = "1100 Congress Ave, Austin, TX 78701";
    censusKnows({ [address]: TEXAS_CAPITOL });
    await member("Ted Cruz", "senator", "TX");
    await member("John Cornyn", "senator", "TX");
    await member("Lloyd Doggett", "representative", "TX", "37");
    await member("Michael McCaul", "representative", "TX", "10");
    await houseTermsEnd("2027-01-03");
    // Puerto Rico's resident commissioner serves four years.
    await member("Pablo Hernández", "representative", "PR", "At Large");
    await getTestPrisma().representative.updateMany({
      where: { state: "PR" },
      data: { termEnd: new Date("2029-01-03") },
    });

    const doggett = {
      names: ["John Cornyn", "Lloyd Doggett", "Ted Cruz"],
      vacant: [],
    };
    expect(await lookUp(address)).toEqual(doggett);
    expect(asked).toEqual(["Current_Current", "ACS2025_Current"]);

    // The 120th Congress convenes. Until its members are in our list, the new
    // map would give this address to somebody who never represented it.
    setNow("2027-01-03T20:00:00Z");
    expect(await lookUp(address)).toEqual(doggett);

    // They are now, and the answer kept from the old map must not outlive it.
    asked = [];
    await houseTermsEnd("2029-01-03");
    expect((await lookUp(address))?.names).toEqual([
      "John Cornyn",
      "Michael McCaul",
      "Ted Cruz",
    ]);
    expect(asked).toEqual(["Current_Current"]);
  });

  it("names members as they're known", async () => {
    const montpelier = "115 State St, Montpelier, VT 05633";
    censusKnows({ [montpelier]: { state: "VT", next: "5000", now: "5000" } });
    await member("Bernard Sanders", "senator", "VT");
    await getTestPrisma().representative.updateMany({
      data: { nickname: "Bernie", officialName: "Bernard Sanders" },
    });
    expect((await lookUp(montpelier))?.names).toEqual(["Bernie Sanders"]);
  });

  it("gives the one member of a state or territory with a single seat", async () => {
    const montpelier = "115 State St, Montpelier, VT 05633";
    const washington = "1350 Pennsylvania Ave NW, Washington, DC 20004";
    censusKnows({
      [montpelier]: { state: "VT", next: "5000", now: "5000" },
      [washington]: { state: "DC", next: "1198", now: "1198" },
    });
    await member("Bernard Sanders", "senator", "VT");
    await member("Peter Welch", "senator", "VT");
    await member("Becca Balint", "representative", "VT", "At Large");
    await member("Eleanor Norton", "representative", "DC", null);

    expect(await lookUp(montpelier)).toEqual({
      names: ["Becca Balint", "Bernard Sanders", "Peter Welch"],
      vacant: [],
    });
    expect(await lookUp(washington)).toEqual({
      names: ["Eleanor Norton"],
      vacant: [],
    });
  });

  it("leaves out people who have left, next to their successors or alone", async () => {
    const columbus = "90 W Broad St, Columbus, OH 43215";
    const losAngeles = "4025 City Terrace Dr, Los Angeles, CA 90063";
    censusKnows({
      [columbus]: { state: "OH", next: "3915", now: "3915" },
      [losAngeles]: { state: "CA", next: "0634", now: "0634" },
    });
    await member("Bernie Moreno", "senator", "OH");
    await member("Jon Husted", "former_senator", "OH");
    await member("Sherrod Brown", "senator", "OH");
    await member("Mike Carey", "representative", "OH", "15");
    await member("Alejandro Padilla", "senator", "CA");
    await member("Adam Schiff", "senator", "CA");
    await member("Jimmy Gomez", "former_representative", "CA", "34");
    await member("Kevin Kiley", "representative", "CA", "3");

    expect(await lookUp(columbus)).toEqual({
      names: ["Bernie Moreno", "Mike Carey", "Sherrod Brown"],
      vacant: [],
    });
    expect(await lookUp(losAngeles)).toEqual({
      names: ["Adam Schiff", "Alejandro Padilla"],
      vacant: ["representative CA-34"],
    });
  });

  it("doesn't fill a vacant seat with the member next door", async () => {
    // The state's only other House member isn't this address's.
    const address = "200 Bedford St, Manchester, NH 03101";
    censusKnows({ [address]: { state: "NH", next: "3301", now: "3301" } });
    await member("Jeanne Shaheen", "senator", "NH");
    await member("Maggie Goodlander", "representative", "NH", "2");

    expect(await lookUp(address)).toEqual({
      names: ["Jeanne Shaheen"],
      vacant: ["senator NH", "representative NH-1"],
    });
  });

  it("remembers where an address is, not who represents it", async () => {
    const address = "100 N Wilcox St, Castle Rock, CO 80104";
    censusKnows({ [address]: { state: "CO", next: "0804", now: "0804" } });
    await member("Lauren Boebert", "representative", "CO", "4");
    expect((await lookUp(address))?.names).toEqual(["Lauren Boebert"]);
    const requests = asked.length;

    await getTestPrisma().representative.updateMany({
      where: { lastName: "Boebert" },
      data: { chamber: "former_representative" },
    });
    const after = await lookUp(address);
    expect(after?.names).toEqual([]);
    expect(after?.vacant).toContain("representative CO-4");
    expect(asked).toHaveLength(requests);
  });

  it("finds a place by its coordinates when the address search can't", async () => {
    server.use(
      http.get(`${CENSUS}/onelineaddress`, () =>
        HttpResponse.json({ result: { addressMatches: [] } }),
      ),
      http.get("https://photon.komoot.io/api/", () =>
        HttpResponse.json({
          features: [
            {
              geometry: { coordinates: [-66.1163, 18.4655] },
              properties: { countrycode: "US" },
            },
          ],
        }),
      ),
      http.get(`${CENSUS}/coordinates`, ({ request }) => {
        const query = new URL(request.url).searchParams;
        expect([query.get("x"), query.get("y")]).toEqual([
          "-66.1163",
          "18.4655",
        ]);
        const [, congress] = CONGRESS_OF_MAP[query.get("vintage")!];
        return HttpResponse.json({
          result: { geographies: layerFor("7298", congress) },
        });
      }),
    );
    await member("Pablo Hernández", "representative", "PR", "At Large");

    expect(await lookUp("153 Calle San Francisco, San Juan, PR 00901")).toEqual(
      { names: ["Pablo Hernández"], vacant: [] },
    );
  });

  it("gives no answer rather than a district from another Congress", async () => {
    const address = "201 W Capitol Ave, Jefferson City, MO 65101";
    censusKnows({ [address]: { state: "MO", next: "2905" } });
    await member("Bob Onder", "representative", "MO", "3");
    await member("Emanuel Cleaver", "representative", "MO", "5");

    expect(await lookUp(address)).toBeNull();
  });

  describe("when Geocodio is set up", () => {
    // A new address each time, because answers are kept.
    let address = "";
    let suite = 0;

    beforeEach(async () => {
      suite += 1;
      address = `1100 Congress Ave, Suite ${suite}, Austin, TX 78701`;
      censusKnows({ [address]: TEXAS_CAPITOL });
      await member("Lloyd Doggett", "representative", "TX", "37");
      await member("Michael McCaul", "representative", "TX", "10");
    });

    function geocodioSays(congressional_districts?: object[]) {
      process.env.GEOCODIO_API_KEY = "test-key";
      server.use(
        http.get("https://api.geocod.io/v1.9/geocode", () =>
          HttpResponse.json({
            results: [
              {
                accuracy: 1,
                address_components: { state: "TX" },
                fields: { congressional_districts },
              },
            ],
          }),
        ),
      );
    }

    it("takes its answer and asks nobody else", async () => {
      geocodioSays([{ district_number: 37, congress_number: "119th" }]);
      expect((await lookUp(address))?.names).toEqual(["Lloyd Doggett"]);
      expect(asked).toEqual([]);
    });

    it("turns to the Census when it gives no district", async () => {
      geocodioSays();
      expect((await lookUp(address))?.names).toEqual(["Lloyd Doggett"]);
    });

    it("turns to the Census when it has another Congress's map", async () => {
      await houseTermsEnd("2027-01-03");
      setNow("2027-01-03T20:00:00Z");
      geocodioSays([{ district_number: 10, congress_number: "120th" }]);
      expect((await lookUp(address))?.names).toEqual(["Lloyd Doggett"]);

      await houseTermsEnd("2029-01-03");
      setNow("2027-01-04T12:00:00Z");
      geocodioSays([{ district_number: 37, congress_number: "119th" }]);
      expect((await lookUp(address))?.names).toEqual(["Michael McCaul"]);
    });
  });
});
