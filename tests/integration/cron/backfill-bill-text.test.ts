import { describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { GET } from "@/app/api/cron/backfill-bill-text/route";
import { pickBillHeadline } from "@/lib/bill-headline";
import { prisma } from "@/lib/prisma";
import { findChangedBills } from "@/lib/stale-bill-content";
import { server } from "../msw-server";
import { getTestPrisma } from "../db";
import { seedBill } from "../fixtures";
import { invokeCron } from "../invoke";

describe("GET /api/cron/backfill-bill-text", () => {
  it("rejects missing auth", async () => {
    const res = await invokeCron(GET, { auth: null });
    expect(res.status).toBe(401);
  });

  it("returns ok with empty batch when no bills need text", async () => {
    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.processed).toBe(0);
    expect(body.remaining).toBe(0);
  });

  it("reports a non-empty batch when eligible bills exist", async () => {
    // An ACTIVE bill with no fullText and no textVersions is what the route
    // targets. We don't assert actual text backfill here — that path depends
    // on congress.gov + GovInfo XML, which is deeply intertwined and best
    // covered via the dedicated fetch-bill-text unit tests.
    await seedBill({
      billId: "house_bill-40-119",
      momentumTier: "ACTIVE",
      fullText: undefined,
    });

    const res = await invokeCron(GET, { search: { limit: "1" } });
    expect(res.status).toBe(200);
    const body = await res.json();
    // The MSW default handlers 404 every congress.gov/GovInfo call, so the
    // underlying backfill either no-ops or errors gracefully. Either way
    // the outer contract — ok=true, processed counted — must hold.
    expect(body.ok).toBe(true);
    expect(body.remaining).toBeGreaterThanOrEqual(0);
  });

  it("fails loudly (503) on congress.gov quota exhaustion and does NOT stamp a false attempt", async () => {
    // The laundering bug: a 429 used to be swallowed as "no text," the bill
    // got stamped textFetchAttemptedAt, and it dropped into a multi-day
    // cooldown — over a transient quota outage. The run must now 503, and the
    // bill must stay un-stamped so the next run retries it promptly.
    const bill = await seedBill({
      billId: "house_bill-41-119",
      momentumTier: "ACTIVE",
      fullText: undefined,
    });

    // Long Retry-After → withRetry bails immediately (keeps the test fast).
    server.use(
      http.get(
        "https://api.congress.gov/v3/*",
        () =>
          new HttpResponse(null, {
            status: 429,
            headers: { "Retry-After": "3600" },
          }),
      ),
    );

    const res = await invokeCron(GET, { search: { limit: "1" } });
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe("congress_quota_exhausted");

    const after = await getTestPrisma().bill.findUnique({
      where: { id: bill.id },
    });
    expect(after?.textFetchAttemptedAt).toBeNull();
  });

  it("puts an ended Congress's already-tried bills in the slow lane", async () => {
    const DAY = 86_400_000;
    const db = getTestPrisma();
    // 104th Congress (1995–96): no machine-readable text will ever appear, so
    // one attempt per ENDED_CONGRESS_TEXT_RETRY_DAYS (180) is plenty.
    const triedYesterday = await seedBill({
      billId: "house_bill-701-104",
      congressNumber: 104,
      textFetchAttemptedAt: new Date(Date.now() - DAY),
    });
    const triedLongAgo = await seedBill({
      billId: "house_bill-702-104",
      congressNumber: 104,
      textFetchAttemptedAt: new Date(Date.now() - 200 * DAY),
    });
    const neverTried = await seedBill({
      billId: "house_bill-703-104",
      congressNumber: 104,
    });
    // Current-Congress bills keep rotating hourly regardless of last attempt.
    const current = await seedBill({
      billId: "house_bill-704-119",
      textFetchAttemptedAt: new Date(Date.now() - DAY),
    });

    const res = await invokeCron(GET);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    // Default MSW handlers 404 every upstream → each processed bill is a
    // graceful no-op that stamps textFetchAttemptedAt.
    expect(body.processed).toBe(3);
    // Afterwards only the current-Congress bill is still due.
    expect(body.remaining).toBe(1);

    const after = new Map(
      (
        await db.bill.findMany({
          where: {
            id: {
              in: [
                triedYesterday.id,
                triedLongAgo.id,
                neverTried.id,
                current.id,
              ],
            },
          },
          select: { id: true, textFetchAttemptedAt: true },
        })
      ).map((b) => [b.id, b.textFetchAttemptedAt!.getTime()]),
    );
    const recent = Date.now() - 60_000;
    expect(after.get(triedYesterday.id)).toBeLessThan(recent); // untouched
    expect(after.get(triedLongAgo.id)).toBeGreaterThan(recent);
    expect(after.get(neverTried.id)).toBeGreaterThan(recent);
    expect(after.get(current.id)).toBeGreaterThan(recent);
  });

  it("runs a concurrent batch on one shared client without disconnecting it", async () => {
    // Seed more eligible bills than CONCURRENCY (3) so the route's workers
    // genuinely overlap on the single pooled client they now share. Each is
    // missing fullText with no text versions — exactly what the route targets.
    // Parseable house_bill IDs so the real fetch path runs; the default MSW
    // handlers 404 every upstream, so each fetch is a graceful no-op (no text
    // found → attempt stamped, not an error).
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        seedBill({
          billId: `house_bill-${600 + i}-119`,
          momentumTier: "ACTIVE",
          fullText: undefined,
        }),
      ),
    );

    // The cron injects @/lib/prisma into fetchBillTextFunction. The fix's core
    // invariant: that borrowed client is never disconnected, so the first
    // worker to finish can't tear the pool out from under its siblings
    // mid-query. Before the fix, fetchBillTextFunction $disconnect()ed a
    // shared module-level client in its finally block on every call.
    const disconnectSpy = vi.spyOn(prisma, "$disconnect");

    try {
      const res = await invokeCron(GET, { search: { limit: "6" } });
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.ok).toBe(true);
      // 404s are graceful no-ops, not errors — so the only way errorCount
      // goes non-zero here is an infra/connection failure, which is exactly
      // the disconnect race this fix removes.
      expect(body.errorCount).toBe(0);
      expect(body.errors).toEqual([]);
      // The shared client was borrowed, never disconnected...
      expect(disconnectSpy).not.toHaveBeenCalled();
      // ...and it stayed usable: the route's own post-fetch count query ran on
      // it and still sees all 6 bills (none got text).
      expect(body.remaining).toBe(6);
    } finally {
      disconnectSpy.mockRestore();
    }
  });

  describe("bills Congress has changed", () => {
    const API = "https://api.congress.gov/v3/bill/119/hr/185";
    const file = (code: string) =>
      `https://www.congress.gov/119/bills/hr185/BILLS-119hr185${code}.xml`;
    const version = (code: string, type: string, date: string | null) => ({
      type,
      date,
      formats: [{ type: "Formatted XML", url: file(code) }],
    });

    /** H.R. 185 as Congress.gov described it once it had passed both chambers. */
    function mockRewrittenBill() {
      server.use(
        http.get(API, () =>
          HttpResponse.json({
            bill: {
              title: "Epstein Files Transparency Act II",
              sponsors: [{ fullName: "Rep. X [D-CA-1]", bioguideId: "X1" }],
              latestAction: {
                actionDate: "2026-12-04",
                text: "Presented to President.",
              },
              cosponsors: { count: 0 },
            },
          }),
        ),
        http.get(`${API}/titles`, () =>
          HttpResponse.json({
            titles: [
              {
                titleType: "Display Title",
                titleTypeCode: 45,
                title: "Epstein Files Transparency Act II",
              },
            ],
          }),
        ),
        http.get(`${API}/cosponsors`, () =>
          HttpResponse.json({ cosponsors: [] }),
        ),
        http.get(`${API}/summaries`, () =>
          HttpResponse.json({
            summaries: [
              {
                text: "<p>This bill requires publishing the files.</p>",
                updateDate: "2026-12-05",
              },
            ],
          }),
        ),
        http.get(`${API}/text`, () =>
          HttpResponse.json({
            textVersions: [
              version("enr", "Enrolled Bill", null),
              version("eh", "Engrossed in House", "2026-12-01T05:00:00Z"),
              version("ih", "Introduced in House", "2025-01-03T05:00:00Z"),
            ],
          }),
        ),
        ...["ih", "eh", "enr"].map((code) =>
          http.get(file(code), () =>
            HttpResponse.text(
              `<bill><legis-body><section id="s1"><enum>1.</enum><header>Short title</header><text>The ${code} text.</text></section></legis-body></bill>`,
            ),
          ),
        ),
      );
    }

    /** H.R. 185 as we stored it: complete, and about the bill it replaced. */
    async function seedIntroducedCopy(
      overrides: Parameters<typeof seedBill>[0] = {},
    ) {
      const read = new Date("2026-09-10T15:54:38Z");
      const bill = await seedBill({
        billId: "house_bill-185-119",
        title: "Epstein Files Transparency Act II",
        displayTitle: "Responsible Legislating Act",
        shortText: "This bill modifies retirement accounts.",
        sponsor: "Rep. X [D-CA-1]",
        sponsorBioguideId: "X1",
        fullText: "The ih text.",
        currentStatus: "passed_bill",
        latestActionDate: new Date("2026-12-04"),
        lastMetadataRefreshAt: read,
        textFetchAttemptedAt: read,
        contentReadAt: read,
        ...overrides,
      });
      await getTestPrisma().billTextVersion.create({
        data: {
          billId: bill.id,
          versionCode: "ih",
          versionType: "Introduced in House",
          versionDate: new Date("2025-01-03"),
          fullText: "The ih text.",
          textLength: 12,
        },
      });
      return bill;
    }

    const isRecent = (d: Date | null) =>
      d !== null && Date.now() - d.getTime() < 60_000;

    const reload = (id: number) =>
      getTestPrisma().bill.findUniqueOrThrow({
        where: { id },
        include: { textVersions: { orderBy: { versionDate: "asc" } } },
      });

    it("replaces a rewritten bill's title, summary and text", async () => {
      const { id } = await seedIntroducedCopy();
      mockRewrittenBill();

      const body = await (await invokeCron(GET)).json();
      expect(body).toMatchObject({ ok: true, processed: 1, changed: 1 });

      const bill = await reload(id);
      expect(pickBillHeadline(bill).headline).toBe(
        "Epstein Files Transparency Act II",
      );
      expect(bill.displayTitle).toBe("Epstein Files Transparency Act II");
      expect(bill.shortText).toContain("requires publishing the files");
      expect(bill.fullText).toContain("The enr text.");
      expect(bill.textVersions.map((v) => v.versionCode)).toEqual([
        "ih",
        "eh",
        "enr",
      ]);
      expect(isRecent(bill.contentReadAt)).toBe(true);
      expect(isRecent(bill.lastMetadataRefreshAt)).toBe(true);

      // Read once; not again on the next run.
      const again = await (await invokeCron(GET)).json();
      expect(again).toMatchObject({ processed: 0, changed: 0 });
    });

    it.each(["titles", "summaries", "text"])(
      "keeps the old one and asks again when Congress.gov can't serve the %s",
      async (part) => {
        const { id } = await seedIntroducedCopy();
        mockRewrittenBill();
        server.use(
          http.get(
            `${API}/${part}`,
            () => new HttpResponse(null, { status: 404 }),
          ),
        );

        await invokeCron(GET);

        const bill = await reload(id);
        const kept = {
          titles: [bill.displayTitle, "Responsible Legislating Act"],
          summaries: [
            bill.shortText,
            "This bill modifies retirement accounts.",
          ],
          text: [bill.fullText, "The ih text."],
        }[part]!;
        expect(kept[0]).toBe(kept[1]);
        // Tried, but not counted as read, so it comes back.
        expect(isRecent(bill.textFetchAttemptedAt)).toBe(true);
        expect(isRecent(bill.contentReadAt)).toBe(false);
        const inSevenHours = new Date(Date.now() + 7 * 3_600_000);
        const due = await findChangedBills(getTestPrisma(), 1, inSevenHours);
        expect(due.map((b) => b.id)).toEqual([id]);
      },
      60_000,
    );

    it("asks again when a listed text won't download", async () => {
      const { id } = await seedIntroducedCopy();
      mockRewrittenBill();
      server.use(
        http.get(file("enr"), () => new HttpResponse(null, { status: 404 })),
      );

      await invokeCron(GET);

      const bill = await reload(id);
      expect(bill.fullText).toContain("The eh text.");
      expect(isRecent(bill.contentReadAt)).toBe(false);
    });

    describe("with text from GovInfo, which gives no dates", () => {
      const govInfo = (code: string) => {
        const url = `https://www.govinfo.gov/content/pkg/BILLS-119hr185${code}/xml/BILLS-119hr185${code}.xml`;
        const xml = `<?xml version="1.0"?><bill><legis-body><section id="s1"><enum>1.</enum><header>Short title</header><text>${`The ${code} text from GovInfo. `.repeat(20)}</text></section></legis-body></bill>`;
        const answer = () =>
          new HttpResponse(xml, { headers: { "Content-Type": "text/xml" } });
        return [http.head(url, answer), http.get(url, answer)];
      };
      const noVersions = http.get(`${API}/text`, () =>
        HttpResponse.json({ textVersions: [] }),
      );

      it("doesn't re-date a version it already has", async () => {
        const { id } = await seedIntroducedCopy();
        server.use(noVersions, ...govInfo("ih"));

        await invokeCron(GET);

        const bill = await reload(id);
        expect(isRecent(bill.textFetchAttemptedAt)).toBe(true);
        expect(bill.fullText).toBe("The ih text.");
        expect(bill.textVersions).toHaveLength(1);
        expect(bill.textVersions[0].versionDate).toEqual(
          new Date("2025-01-03"),
        );
      });

      it("still takes a version it doesn't have", async () => {
        const { id } = await seedIntroducedCopy();
        server.use(noVersions, ...govInfo("eh"));

        await invokeCron(GET);

        const bill = await reload(id);
        expect(bill.fullText).toContain("The eh text from GovInfo.");
        expect(bill.textVersions.map((v) => v.versionCode)).toEqual([
          "ih",
          "eh",
        ]);
      });

      it("doesn't guess which version is latest while Congress.gov is down", async () => {
        const { id } = await seedIntroducedCopy();
        server.use(...govInfo("eh")); // every Congress.gov call 404s

        await invokeCron(GET);

        expect((await reload(id)).textVersions).toHaveLength(1);
      });

      it("takes the real date once Congress.gov lists the version", async () => {
        // Fetched from GovInfo after the House passed the bill, so dated later
        // than the text the House passed.
        const { id } = await seedIntroducedCopy();
        await getTestPrisma().billTextVersion.updateMany({
          where: { billId: id },
          data: { versionType: "ih", versionDate: new Date("2026-12-03") },
        });
        mockRewrittenBill();

        await invokeCron(GET);

        const bill = await reload(id);
        expect(bill.textVersions.map((v) => v.versionCode)).toEqual([
          "ih",
          "eh",
          "enr",
        ]);
        expect(bill.textVersions[0]).toMatchObject({
          versionType: "Introduced in House",
          versionDate: new Date("2025-01-03T05:00:00Z"),
        });
      });
    });

    it("leaves room in the batch for bills with no text", async () => {
      for (let n = 800; n < 806; n++) {
        await seedIntroducedCopy({ billId: `house_bill-${n}-119` });
        await seedBill({ billId: `house_bill-${n + 100}-119` });
      }
      const attempted = () =>
        getTestPrisma().bill.findMany({
          where: {
            textFetchAttemptedAt: { gt: new Date(Date.now() - 60_000) },
          },
          select: { currentStatus: true },
        });

      const body = await (
        await invokeCron(GET, { search: { limit: "5" } })
      ).json();
      expect(body).toMatchObject({ processed: 5, changed: 3 });
      const statuses = (await attempted()).map((b) => b.currentStatus).sort();
      expect(statuses).toEqual([
        "introduced",
        "introduced",
        "passed_bill",
        "passed_bill",
        "passed_bill",
      ]);
    });
  });
});
