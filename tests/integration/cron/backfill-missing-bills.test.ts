import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { delay, http, HttpResponse } from "msw";
import { GET } from "@/app/api/cron/backfill-missing-bills/route";
import { MISSING_BILLS, backfillMissingBills } from "@/lib/missing-bills";
import { server } from "../msw-server";
import { getTestPrisma } from "../db";
import { seedBill } from "../fixtures";
import { invokeCron } from "../invoke";

interface OfficialBill {
  title?: string;
  introducedDate?: string;
  /** Oldest first. The last is also the bill's latest action. */
  actions?: {
    actionDate: string;
    text: string;
    type: string;
    sourceSystem?: { name: string };
  }[];
  sponsors?: { bioguideId: string; fullName: string }[];
  cosponsors?: { count: number };
  policyArea?: { name: string };
  /** What its introduced text says, once that's published. */
  text?: string;
}

const REFERRED = {
  actionDate: "2025-03-04",
  text: "Referred to the House Committee on Ways and Means.",
  type: "IntroReferral",
};

/** An answer withRetry doesn't wait to try again after. */
const refusal = (status: number) =>
  HttpResponse.json({}, { status, headers: { "Retry-After": "3600" } });

/** Congress.gov listing these bills, keyed "119/hr/7". A number it doesn't list
 *  is a 404. Returns the bills it was asked for. */
function congressLists(bills: Record<string, OfficialBill>): Set<string> {
  const asked = new Set<string>();
  const base = "https://api.congress.gov/v3/bill/:congress/:type";
  server.use(
    http.get(base, ({ params }) => {
      const listed = Object.keys(bills).filter((key) =>
        key.startsWith(`${params.congress}/${params.type}/`),
      );
      return HttpResponse.json({
        bills: [],
        pagination: { count: listed.length },
      });
    }),
    http.get(`${base}/:number`, ({ params }) => {
      const key = `${params.congress}/${params.type}/${params.number}`;
      asked.add(key);
      const bill = bills[key];
      if (!bill) return HttpResponse.json({}, { status: 404 });
      const { actions = [REFERRED], text: _, ...record } = bill;
      const latest = actions.at(-1);
      return HttpResponse.json({
        bill: {
          title: `The ${key} Act`,
          introducedDate: "2025-03-03",
          updateDate: "2025-08-06T23:26:15Z",
          latestAction: latest && {
            actionDate: latest.actionDate,
            text: latest.text,
          },
          ...record,
        },
      });
    }),
    http.get(`${base}/:number/actions`, ({ params }) =>
      HttpResponse.json({
        actions: [
          ...(bills[`${params.congress}/${params.type}/${params.number}`]
            ?.actions ?? [REFERRED]),
        ].reverse(),
      }),
    ),
    http.get(`${base}/:number/text`, ({ params }) => {
      const { congress, type, number } = params;
      const file = `BILLS-${congress}${type}${number}ih.xml`;
      return HttpResponse.json({
        textVersions: bills[`${congress}/${type}/${number}`]?.text
          ? [
              {
                type: "Introduced in House",
                date: "2025-03-03T05:00:00Z",
                formats: [
                  {
                    type: "Formatted XML",
                    url: `https://www.congress.gov/${congress}/bills/${type}${number}/${file}`,
                  },
                ],
              },
            ]
          : [],
      });
    }),
    http.get(
      "https://www.govinfo.gov/content/pkg/:package/xml/:file",
      ({ params }) => {
        const [, congress, type, number] =
          /^BILLS-(\d+)([a-z]+)(\d+)ih$/.exec(`${params.package}`) ?? [];
        const text = bills[`${congress}/${type}/${number}`]?.text;
        return text
          ? HttpResponse.text(
              `<?xml version="1.0"?><bill><legis-body><section id="s1"><enum>1.</enum><header>Short title</header><text>${text}</text></section></legis-body></bill>`,
            )
          : new HttpResponse(null, { status: 404 });
      },
    ),
    ...["titles", "summaries", "cosponsors"].map((list) =>
      http.get(`${base}/:number/${list}`, () =>
        HttpResponse.json({ [list]: [] }),
      ),
    ),
  );
  return asked;
}

const billIds = async () =>
  (
    await getTestPrisma().bill.findMany({
      select: { billId: true },
      orderBy: { billId: "asc" },
    })
  ).map((b) => b.billId);

/** When the job last found nothing missing. */
const completeAt = async () =>
  (
    await getTestPrisma().ingestCursor.findUnique({
      where: { key: MISSING_BILLS },
    })
  )?.cursor;

const run = async (search?: Record<string, number>) => {
  const res = await invokeCron(GET, { search });
  expect(res.status).toBe(200);
  return res.json();
};

const at = (iso: string) => vi.setSystemTime(new Date(iso));

describe("GET /api/cron/backfill-missing-bills", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("2026-12-29T14:00:00Z");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects missing auth", async () => {
    const res = await invokeCron(GET, { auth: null });
    expect(res.status).toBe(401);
  });

  it("imports every bill on Congress.gov's lists that we lack", async () => {
    await seedBill({ billId: "house_bill-1-119" });
    await seedBill({ billId: "senate_bill-2-119" });
    const asked = congressLists({
      "119/hr/1": {},
      "119/hr/2": {},
      "119/hr/3": {},
      "119/s/1": {},
      "119/s/2": {},
      "119/hconres/1": {},
    });

    expect(await run()).toMatchObject({ created: 4, stillMissing: 0 });
    expect(await billIds()).toEqual([
      "house_bill-1-119",
      "house_bill-2-119",
      "house_bill-3-119",
      "house_concurrent_resolution-1-119",
      "senate_bill-1-119",
      "senate_bill-2-119",
    ]);
    // It only looks up what we don't have.
    expect([...asked].sort()).toEqual([
      "119/hconres/1",
      "119/hr/2",
      "119/hr/3",
      "119/s/1",
    ]);
  });

  it("stores the sponsor and history, so a bill that has passed says so", async () => {
    congressLists({
      "119/sres/1": {
        title: "A resolution honoring the town of Weston.",
        actions: [
          {
            actionDate: "2025-05-01",
            text: "Introduced in Senate",
            type: "IntroReferral",
          },
          {
            actionDate: "2025-05-01",
            text: "Submitted in the Senate, considered, and agreed to without amendment and with a preamble by Unanimous Consent.",
            type: "Floor",
            sourceSystem: { name: "Senate" },
          },
        ],
        sponsors: [
          { bioguideId: "J000293", fullName: "Sen. Johnson, Ron [R-WI]" },
        ],
        cosponsors: { count: 2 },
        policyArea: { name: "Government Operations and Politics" },
      },
    });

    await run();
    const bill = await getTestPrisma().bill.findUniqueOrThrow({
      where: { billId: "senate_resolution-1-119" },
      include: { actions: true },
    });
    expect(bill).toMatchObject({
      title: "A resolution honoring the town of Weston.",
      billType: "senate_resolution",
      congressNumber: 119,
      currentChamber: "senate",
      currentStatus: "passed_simpleres",
      introducedDate: new Date("2025-03-03"),
      currentStatusDate: new Date("2025-05-01"),
      latestActionDate: new Date("2025-05-01"),
      sponsor: "Sen. Johnson, Ron [R-WI]",
      sponsorBioguideId: "J000293",
      cosponsorCount: 2,
      policyArea: "Government Operations and Politics",
    });
    expect(bill.actions).toHaveLength(2);
    // Read, so backfill-bill-actions needn't.
    expect(bill.lastActionRefreshAt).not.toBeNull();
  });

  it("brings in the text as well, if it's out", async () => {
    congressLists({
      "119/hr/1": {
        text: "This Act may be cited as the Light in Every Library Act of 2025, or as the Lamp Act.",
      },
      "119/hr/2": {},
    });

    await run();
    const read = await getTestPrisma().bill.findMany({
      select: { fullText: true, textFetchAttemptedAt: true },
      orderBy: { billId: "asc" },
    });
    expect(read[0].fullText).toContain("or as the Lamp Act.");
    expect(read[1].fullText).toBeNull();
    // Neither is in backfill-bill-text's way as a bill it has never tried.
    expect(read.every((b) => b.textFetchAttemptedAt !== null)).toBe(true);
  });

  it("doesn't import a number set aside for a party's leaders", async () => {
    congressLists({
      "119/hr/1": { title: "Reserved for the Speaker.", actions: [] },
      "119/hr/2": {},
      "119/hr/3": { title: "Reserved for the Minority Leader.", actions: [] },
    });

    expect(await run()).toMatchObject({
      created: 1,
      reserved: 2,
      stillMissing: 0,
    });
    expect(await billIds()).toEqual(["house_bill-2-119"]);
  });

  it("doesn't count a number Congress.gov hasn't posted yet", async () => {
    // H.R. 3 went up before H.R. 2.
    const lists: Record<string, OfficialBill> = {
      "119/hr/1": {},
      "119/hr/3": {},
    };
    congressLists(lists);
    expect(await run()).toMatchObject({
      created: 1,
      unlisted: 1,
      stillMissing: 0,
    });

    lists["119/hr/2"] = {};
    expect(await run()).toMatchObject({ created: 2, stillMissing: 0 });
    expect(await billIds()).toEqual([
      "house_bill-1-119",
      "house_bill-2-119",
      "house_bill-3-119",
    ]);
  });

  it("brings in a batch at a time, and remembers when it last had them all", async () => {
    congressLists(
      Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`119/hr/${n}`, {}])),
    );

    // The first run starts the clock.
    expect(await run({ limit: 2 })).toMatchObject({
      created: 2,
      stillMissing: 3,
    });
    expect(await completeAt()).toEqual(new Date("2026-12-29T14:00:00Z"));

    // One that leaves some missing doesn't restart it.
    at("2026-12-29T20:00:00Z");
    const second = await run({ limit: 2 });
    expect(second).toMatchObject({ created: 2, stillMissing: 1 });
    expect(second.examples).toHaveLength(1);
    expect(await completeAt()).toEqual(new Date("2026-12-29T14:00:00Z"));

    at("2026-12-30T02:00:00Z");
    expect(await run({ limit: 2 })).toMatchObject({
      created: 1,
      stillMissing: 0,
    });
    expect(await completeAt()).toEqual(new Date("2026-12-30T02:00:00Z"));
    expect(await billIds()).toHaveLength(5);
  });

  it("carries on past bills it can't read, and still counts them missing", async () => {
    congressLists({
      "119/hr/1": {},
      "119/hr/2": {},
      "119/hr/3": {},
      "119/hr/4": { introducedDate: undefined },
    });
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/2", () => refusal(500)),
      // Stored without its history, it would say "introduced" whatever it did.
      http.get("https://api.congress.gov/v3/bill/119/hr/3/actions", () =>
        refusal(500),
      ),
    );

    const result = await run();
    expect(result).toMatchObject({
      created: 1,
      stillMissing: 3,
    });
    expect(result.examples.sort()).toEqual([
      "house_bill-2-119",
      "house_bill-3-119",
      "house_bill-4-119",
    ]);
    expect(result.errors.sort()).toEqual([
      "house_bill-2-119: Request failed with status code 500",
      "house_bill-3-119: Congress.gov didn't give the actions of house_bill-3-119",
      "house_bill-4-119: Congress.gov gives no introduction date for house_bill-4-119",
    ]);
    expect(await billIds()).toEqual(["house_bill-1-119"]);
  });

  it("isn't fooled by a list that comes back too short", async () => {
    congressLists({ "119/hr/1": {}, "119/hr/2": {}, "119/hr/3": {} });
    await run();
    await getTestPrisma().bill.delete({
      where: { billId: "house_bill-2-119" },
    });

    at("2026-12-29T20:00:00Z");
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr", () =>
        HttpResponse.json({ bills: [], pagination: { count: 0 } }),
      ),
      http.get("https://api.congress.gov/v3/bill/119/hr/2", () => refusal(500)),
    );
    expect(await run()).toMatchObject({
      stillMissing: 1,
      examples: ["house_bill-2-119"],
    });
    expect(await completeAt()).toEqual(new Date("2026-12-29T14:00:00Z"));
  });

  it("stops when Congress.gov's hourly quota runs out", async () => {
    congressLists(
      Object.fromEntries(
        Array.from({ length: 100 }, (_, i) => [`119/hr/${i + 1}`, {}]),
      ),
    );
    let refused = 0;
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/:number", () => {
        refused++;
        return refusal(429);
      }),
    );

    expect(await run()).toMatchObject({
      created: 0,
      stillMissing: 100,
      upstreamPaused: true,
    });
    // Those already under way, and no more.
    expect(refused).toBeLessThan(50);
  });

  it("ends at its deadline, with no bill half imported", async () => {
    congressLists({ "119/hr/1": {}, "119/hr/2": {} });
    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/2/actions",
        async () => {
          await delay("infinite");
        },
      ),
    );

    const result = await backfillMissingBills(getTestPrisma(), {
      limit: 10,
      deadlineMs: 2_000,
    });
    expect(result).toMatchObject({
      created: 1,
      stillMissing: 1,
      examples: ["house_bill-2-119"],
      timedOut: true,
    });
    expect(await billIds()).toEqual(["house_bill-1-119"]);
  });

  it("doesn't claim to be complete when it couldn't ask", async () => {
    congressLists({ "119/hr/1": {} });
    await run();
    at("2026-12-29T20:00:00Z");
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/s", () => refusal(503)),
    );

    expect(await run()).toMatchObject({
      stillMissing: null,
      upstreamPaused: true,
    });
    expect(await completeAt()).toEqual(new Date("2026-12-29T14:00:00Z"));
  });

  it("starts on a new Congress at once, and finishes the last one", async () => {
    const lists = { "118/hr/1": {}, "119/hr/1": {}, "120/hr/1": {} };

    // The 118th ended two years ago: it isn't followed, and we never had it.
    congressLists(lists);
    await run();
    expect(await billIds()).toEqual(["house_bill-1-119"]);

    // An hour into the 120th.
    at("2027-01-03T18:00:00Z");
    await getTestPrisma().bill.deleteMany();
    await run();
    expect(await billIds()).toEqual(["house_bill-1-119", "house_bill-1-120"]);

    // By May nothing more of the 119th is on its way.
    at("2027-05-01T14:00:00Z");
    await getTestPrisma().bill.deleteMany();
    await run();
    expect(await billIds()).toEqual(["house_bill-1-120"]);
  });
});
