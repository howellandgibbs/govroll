import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { AxiosError } from "axios";
import {
  billMetadataColumns,
  fetchAllTextVersions,
  fetchBillActions,
  fetchBillCosponsors,
  fetchBillMetadata,
  fetchLawBillIds,
  fetchOfficialBillTitle,
  isQuotaError,
  isTransientCongressError,
  withRetry,
} from "./congress-api";

// A 429 with a long Retry-After makes withRetry bail immediately (the server
// asked for longer than we'll hold the function open), keeping these tests fast
// while still exercising the quota path.
const tooManyRequests = () =>
  new HttpResponse(null, {
    status: 429,
    headers: { "Retry-After": "3600" },
  });

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe("fetchAllTextVersions", () => {
  it("returns versions sorted oldest-first", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/1/text", () =>
        HttpResponse.json({
          textVersions: [
            { date: "2026-03-01", type: "Engrossed", formats: [] },
            { date: "2026-01-15", type: "Introduced", formats: [] },
            { date: "2026-02-10", type: "Reported", formats: [] },
          ],
        }),
      ),
    );

    const versions = await fetchAllTextVersions(119, "hr", 1);

    expect(versions?.map((v) => v.date)).toEqual([
      "2026-01-15",
      "2026-02-10",
      "2026-03-01",
    ]);
  });

  it("returns empty array when API returns no textVersions", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/1/text", () =>
        HttpResponse.json({}),
      ),
    );

    const versions = await fetchAllTextVersions(119, "hr", 1);
    expect(versions).toEqual([]);
  });

  it("returns null on server error, so it can't pass for having no text", async () => {
    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/1/text",
        () => new HttpResponse(null, { status: 500 }),
      ),
    );

    const versions = await fetchAllTextVersions(119, "hr", 1);
    expect(versions).toBeNull();
  });
});

describe("fetchBillActions", () => {
  it("maps Senate/House chamber from sourceSystem.name", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/1/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2026-04-10",
              text: "Passed Senate",
              type: "Floor",
              sourceSystem: { name: "Senate" },
            },
            {
              actionDate: "2026-04-05",
              text: "Reported by House Committee",
              type: "Committee",
              sourceSystem: { name: "House floor actions" },
            },
            {
              actionDate: "2026-04-01",
              text: "Referred to committee",
              type: "IntroReferral",
              sourceSystem: { name: "Library of Congress" },
            },
          ],
        }),
      ),
    );

    const actions = await fetchBillActions(119, "hr", 1);

    expect(actions).not.toBeNull();
    expect(actions).toHaveLength(3);
    expect(actions![0].chamber).toBe("Senate");
    expect(actions![1].chamber).toBe("House");
    expect(actions![2].chamber).toBeNull();
  });

  it("returns null when API response shape is malformed", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/1/actions", () =>
        HttpResponse.json({ actions: "not-an-array" }),
      ),
    );

    const actions = await fetchBillActions(119, "hr", 1);
    expect(actions).toBeNull();
  });
});

describe("fetchBillActions pagination", () => {
  it("follows pagination.next until all actions are fetched", async () => {
    // Congress.gov caps each response at 250. A high-activity bill (NDAA,
    // appropriations) can have 400+ actions across its lifecycle. Without
    // pagination we silently store only the first 250.
    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/999/actions",
        ({ request }) => {
          const url = new URL(request.url);
          const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);
          if (offset === 0) {
            return HttpResponse.json({
              actions: Array.from({ length: 250 }, (_, i) => ({
                actionDate: "2026-04-01",
                text: `action-${i}`,
                type: "Floor",
                sourceSystem: { name: "House" },
              })),
              pagination: {
                count: 270,
                next: "https://api.congress.gov/v3/bill/119/hr/999/actions?offset=250&limit=250",
              },
            });
          }
          return HttpResponse.json({
            actions: Array.from({ length: 20 }, (_, i) => ({
              actionDate: "2026-04-01",
              text: `action-${250 + i}`,
              type: "Floor",
              sourceSystem: { name: "House" },
            })),
            pagination: { count: 270 },
          });
        },
      ),
    );

    const actions = await fetchBillActions(119, "hr", 999);
    expect(actions).not.toBeNull();
    expect(actions).toHaveLength(270);
    expect(actions![0].text).toBe("action-0");
    expect(actions![269].text).toBe("action-269");
  });

  it("stops early when a page returns fewer than limit rows", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/500/actions", () =>
        HttpResponse.json({
          actions: [
            {
              actionDate: "2026-04-01",
              text: "only-one",
              type: "Floor",
              sourceSystem: { name: "House" },
            },
          ],
        }),
      ),
    );

    const actions = await fetchBillActions(119, "hr", 500);
    expect(actions).toHaveLength(1);
  });
});

describe("fetchBillCosponsors pagination", () => {
  it("follows pagination.next past 250", async () => {
    // H.R. 82 (118th) reports 330 cosponsors but we stored 209 pre-fix —
    // the tail was silently lost at the 250 ceiling. Pagination must fetch all.
    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/118/hr/82/cosponsors",
        ({ request }) => {
          const url = new URL(request.url);
          const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);
          if (offset === 0) {
            return HttpResponse.json({
              cosponsors: Array.from({ length: 250 }, (_, i) => ({
                bioguideId: `P${String(i).padStart(6, "0")}`,
                firstName: "First",
                lastName: `Last${i}`,
                party: i % 2 === 0 ? "D" : "R",
                state: "CA",
                district: 1,
                sponsorshipDate: "2024-01-15",
                isOriginalCosponsor: false,
              })),
              pagination: {
                count: 330,
                next: "https://api.congress.gov/v3/bill/118/hr/82/cosponsors?offset=250&limit=250",
              },
            });
          }
          return HttpResponse.json({
            cosponsors: Array.from({ length: 80 }, (_, i) => ({
              bioguideId: `P${String(250 + i).padStart(6, "0")}`,
              firstName: "First",
              lastName: `Last${250 + i}`,
              party: "R",
              state: "TX",
              district: 2,
              sponsorshipDate: "2024-02-20",
              isOriginalCosponsor: false,
            })),
            pagination: { count: 330 },
          });
        },
      ),
    );

    const cosponsors = await fetchBillCosponsors(118, "hr", 82);
    expect(cosponsors).toHaveLength(330);
    expect(cosponsors[0].bioguideId).toBe("P000000");
    expect(cosponsors[329].bioguideId).toBe("P000329");
  });

  it("handles a small bill that fits in one page", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/s/1884/cosponsors", () =>
        HttpResponse.json({
          cosponsors: [
            {
              bioguideId: "C001000",
              firstName: "John",
              lastName: "Cornyn",
              party: "R",
              state: "TX",
              sponsorshipDate: "2025-05-22",
              isOriginalCosponsor: true,
            },
          ],
          pagination: { count: 1 },
        }),
      ),
    );

    const cosponsors = await fetchBillCosponsors(119, "s", 1884);
    expect(cosponsors).toHaveLength(1);
    expect(cosponsors[0].isOriginalCosponsor).toBe(true);
  });

  it("returns partial data if a later page fails (does not throw)", async () => {
    let call = 0;
    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/77/cosponsors",
        ({ request }) => {
          call++;
          const url = new URL(request.url);
          const offset = parseInt(url.searchParams.get("offset") ?? "0", 10);
          if (offset === 0 && call === 1) {
            return HttpResponse.json({
              cosponsors: Array.from({ length: 250 }, (_, i) => ({
                bioguideId: `X${String(i).padStart(6, "0")}`,
                isOriginalCosponsor: false,
              })),
              pagination: {
                count: 400,
                next: "https://api.congress.gov/v3/bill/119/hr/77/cosponsors?offset=250&limit=250",
              },
            });
          }
          return new HttpResponse(null, { status: 500 });
        },
      ),
    );

    const cosponsors = await fetchBillCosponsors(119, "hr", 77);
    // Should still return the first 250 we successfully fetched.
    expect(cosponsors.length).toBeGreaterThanOrEqual(250);
  });
});

describe("fetchLawBillIds", () => {
  it("lists a Congress's laws, public and private, under our own ids", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/law/119", () =>
        HttpResponse.json({
          bills: [
            {
              type: "HJRES",
              number: "20",
              laws: [{ number: "119-1", type: "Public Law" }],
            },
            {
              type: "S",
              number: "5",
              laws: [{ number: "119-1", type: "Private Law" }],
            },
            { type: "S" }, // no number, so there's no bill to name
          ],
        }),
      ),
    );

    expect(await fetchLawBillIds(119)).toEqual([
      "house_joint_resolution-20-119",
      "senate_bill-5-119",
    ]);
  });
});

describe("fetchOfficialBillTitle", () => {
  it("returns the bill title when present", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/s/42", () =>
        HttpResponse.json({
          bill: { title: "A bill to improve civic engagement." },
        }),
      ),
    );

    const title = await fetchOfficialBillTitle(119, "s", 42);
    expect(title).toBe("A bill to improve civic engagement.");
  });

  it("returns null when title is missing", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/s/42", () =>
        HttpResponse.json({ bill: {} }),
      ),
    );

    const title = await fetchOfficialBillTitle(119, "s", 42);
    expect(title).toBeNull();
  });
});

describe("isQuotaError", () => {
  it("is true for a real 429 axios rejection", async () => {
    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/1/text",
        tooManyRequests,
      ),
    );
    let caught: unknown;
    try {
      await fetchAllTextVersions(119, "hr", 1);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeDefined();
    expect(isQuotaError(caught)).toBe(true);
  });

  it("is false for non-429 errors and non-error values", () => {
    expect(isQuotaError(new Error("boom"))).toBe(false);
    expect(isQuotaError(null)).toBe(false);
    expect(isQuotaError("nope")).toBe(false);
    expect(isQuotaError(undefined)).toBe(false);
  });
});

describe("isTransientCongressError", () => {
  // Only `status` is read; build a minimal axios rejection for each code.
  const withStatus = (status: number): AxiosError => {
    const err = new AxiosError("upstream", "ERR_BAD_RESPONSE");
    err.response = {
      status,
      statusText: "",
      data: null,
      headers: {},
      config: {} as never,
    };
    return err;
  };

  it("is true for 429 (quota)", () => {
    expect(isTransientCongressError(withStatus(429))).toBe(true);
  });

  it("is true for any 5xx, including Cloudflare 520-526", () => {
    for (const status of [500, 502, 503, 504, 520, 522, 524]) {
      expect(isTransientCongressError(withStatus(status))).toBe(true);
    }
  });

  it("is true for a network drop (axios error with no HTTP response)", () => {
    const netErr = new AxiosError("socket hang up", "ECONNRESET");
    expect(netErr.response).toBeUndefined();
    expect(isTransientCongressError(netErr)).toBe(true);
  });

  it("is false for a non-429 4xx — a real, non-self-healing failure", () => {
    for (const status of [400, 401, 403, 404]) {
      expect(isTransientCongressError(withStatus(status))).toBe(false);
    }
  });

  it("is false for non-axios errors and non-error values (real bugs surface)", () => {
    expect(isTransientCongressError(new Error("bug"))).toBe(false);
    expect(isTransientCongressError(null)).toBe(false);
    expect(isTransientCongressError("nope")).toBe(false);
    expect(isTransientCongressError(undefined)).toBe(false);
  });
});

describe("withRetry", () => {
  const refused = () => {
    const err = new AxiosError("refused", "ERR_BAD_REQUEST");
    err.response = {
      status: 403,
      statusText: "",
      data: null,
      headers: {},
      config: {} as never,
    };
    return err;
  };

  it("throws at once when shouldRetry rejects the error", async () => {
    // A WAF 403 is an answer: asking again just repeats it.
    let calls = 0;
    const fn = () => {
      calls++;
      return Promise.reject(refused());
    };
    await expect(withRetry(fn, 2, 1, isTransientCongressError)).rejects.toThrow(
      "refused",
    );
    expect(calls).toBe(1);
  });

  it("retries everything by default", async () => {
    let calls = 0;
    const fn = () =>
      ++calls < 3 ? Promise.reject(refused()) : Promise.resolve("ok");
    await expect(withRetry(fn, 2, 1)).resolves.toBe("ok");
    expect(calls).toBe(3);
  });
});

describe("429 quota is surfaced, not laundered into empty results", () => {
  // The bug this guards: a 429 used to be caught and converted to []/null,
  // indistinguishable from "no data exists" — callers then recorded a false
  // "attempt" and cooled the bill down for days. These wrappers must now
  // THROW on 429 so the cron route can fail loudly instead.
  it("fetchAllTextVersions throws on 429 instead of returning []", async () => {
    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/2/text",
        tooManyRequests,
      ),
    );
    await expect(fetchAllTextVersions(119, "hr", 2)).rejects.toThrow();
  });

  it("fetchBillActions throws on 429 instead of returning null", async () => {
    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/3/actions",
        tooManyRequests,
      ),
    );
    await expect(fetchBillActions(119, "hr", 3)).rejects.toThrow();
  });

  it("fetchBillCosponsors throws on 429 instead of returning []", async () => {
    server.use(
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/4/cosponsors",
        tooManyRequests,
      ),
    );
    await expect(fetchBillCosponsors(119, "hr", 4)).rejects.toThrow();
  });

  it("fetchOfficialBillTitle throws on 429 instead of returning null", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/5", tooManyRequests),
    );
    await expect(fetchOfficialBillTitle(119, "hr", 5)).rejects.toThrow();
  });

  it("fetchBillMetadata throws on 429 instead of returning null", async () => {
    // The primary /bill call rejects with 429; metadata must propagate it.
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/6", tooManyRequests),
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/6/cosponsors",
        tooManyRequests,
      ),
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/6/summaries",
        tooManyRequests,
      ),
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/6/titles",
        tooManyRequests,
      ),
    );
    await expect(fetchBillMetadata(119, "hr", 6)).rejects.toThrow();
  });

  // refresh-bill-metadata and fetch-bill-text write what this returns over the
  // stored values, so "couldn't read it" must not look like "there isn't one".
  it("fetchBillMetadata leaves out what it couldn't read", async () => {
    const notFound = () => new HttpResponse(null, { status: 404 });
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/8", () =>
        HttpResponse.json({ bill: { title: "Title" } }),
      ),
      http.get(
        "https://api.congress.gov/v3/bill/119/hr/8/cosponsors",
        notFound,
      ),
      http.get("https://api.congress.gov/v3/bill/119/hr/8/summaries", notFound),
      http.get("https://api.congress.gov/v3/bill/119/hr/8/titles", notFound),
    );
    const columns = billMetadataColumns(
      (await fetchBillMetadata(119, "hr", 8))!,
    );
    expect(columns.shortText).toBeUndefined();
    expect(columns.popularTitle).toBeUndefined();
    expect(columns.displayTitle).toBeUndefined();
    expect(columns.shortTitle).toBeUndefined();
    expect(columns.cosponsorPartySplit).toBeUndefined();
  });

  it("fetchBillMetadata reports null for what Congress.gov doesn't have", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/9", () =>
        HttpResponse.json({ bill: { title: "Title" } }),
      ),
      http.get("https://api.congress.gov/v3/bill/119/hr/9/cosponsors", () =>
        HttpResponse.json({ cosponsors: [] }),
      ),
      http.get("https://api.congress.gov/v3/bill/119/hr/9/summaries", () =>
        HttpResponse.json({ summaries: [] }),
      ),
      http.get("https://api.congress.gov/v3/bill/119/hr/9/titles", () =>
        HttpResponse.json({ titles: [] }),
      ),
    );
    const columns = billMetadataColumns(
      (await fetchBillMetadata(119, "hr", 9))!,
    );
    expect(columns.shortText).toBeNull();
    expect(columns.popularTitle).toBeNull();
    expect(columns.displayTitle).toBeNull();
    expect(columns.shortTitle).toBeNull();
    expect(columns.cosponsorPartySplit).toBeNull();
  });

  describe("CRS summaries of a rewritten bill", () => {
    const chosenFrom = async (
      summaries: Array<{
        text: string;
        updateDate: string;
        [k: string]: string;
      }>,
    ) => {
      server.use(
        http.get("https://api.congress.gov/v3/bill/119/hr/185", () =>
          HttpResponse.json({ bill: { title: "Title" } }),
        ),
        http.get("https://api.congress.gov/v3/bill/119/hr/185/cosponsors", () =>
          HttpResponse.json({ cosponsors: [] }),
        ),
        http.get("https://api.congress.gov/v3/bill/119/hr/185/titles", () =>
          HttpResponse.json({ titles: [] }),
        ),
        http.get("https://api.congress.gov/v3/bill/119/hr/185/summaries", () =>
          HttpResponse.json({ summaries }),
        ),
      );
      return (await fetchBillMetadata(119, "hr", 185))?.shortText;
    };
    const summaryOf = (text: string) =>
      chosenFrom([{ text, updateDate: "2026-12-01" }]);

    // H.R. 185's, as CRS published it when the House took up the rewrite.
    it("keeps the analysis of the new text and drops the old one", async () => {
      expect(
        await summaryOf(
          `<p><em>Two analyses are included below. The first, updated analysis below is based on <a href="https://docs.house.gov/x.pdf">draft bill text</a> that was made available by the House of Representatives and differs from the bill text as introduced. The second analysis is based on the bill text as originally introduced.</em></p><p><strong>Epstein Files Transparency Act II</strong></p><p>This bill strengthens the disclosure requirements.</p><p>It adds <em>one more analysis</em> of records.</p><p><em>The analysis below is based on the bill text as originally introduced. Draft bill text would make this bill a vehicle for the Epstein Files Transparency Act II.&nbsp;</em></p><p><strong>Responsible Legislating Act</strong></p><p>This bill establishes programs related to retirement accounts.</p>`,
        ),
      ).toBe(
        "This bill strengthens the disclosure requirements. It adds one more analysis of records.",
      );
    });

    it("drops a note that the text is a draft", async () => {
      expect(
        await summaryOf(
          `<p><em>The following analysis is based on&nbsp;<a href="https://docs.house.gov/x.pdf">draft bill text</a> that was made available by the House of Representatives.</em></p><p><strong>Extensions Act, 2027</strong></p><p>This bill provides appropriations.</p>`,
        ),
      ).toBe("This bill provides appropriations.");
    });

    it("takes the latest version's summary, not the one edited last", async () => {
      // H.R. 185's on Dec 17 2026, the day it became law. The introduced bill's
      // was edited half an hour after the passed one's.
      const summaries = [
        {
          versionCode: "00",
          actionDesc: "Introduced in House",
          actionDate: "2025-01-04",
          updateDate: "2026-12-17T16:34:01Z",
          text: "<p><strong>Responsible Legislating Act</strong></p><p>This bill establishes or modifies various federal programs.</p>",
        },
        {
          versionCode: "53",
          actionDesc: "Passed House",
          actionDate: "2026-12-02",
          updateDate: "2026-12-17T16:02:46Z",
          text: "<p><strong>Epstein Files Transparency Act II</strong></p><p>This bill strengthens the disclosure requirements.</p>",
        },
      ];
      const passed = "This bill strengthens the disclosure requirements.";
      expect(await chosenFrom(summaries)).toBe(passed);
      expect(await chosenFrom(summaries.toReversed())).toBe(passed);
    });

    it("takes the one edited last when two versions share a day", async () => {
      // H.Res. 590 was introduced and reported on the same day.
      const onJuly17 = (updateDate: string, text: string) => ({
        actionDate: "2025-07-17",
        updateDate,
        text: `<p>${text}</p>`,
      });
      const reported =
        "This resolution adopts H.R. 4, the Rescissions Act of 2025, as amended by the Senate.";
      expect(
        await chosenFrom([
          onJuly17(
            "2026-07-07T15:09:07Z",
            "This resolution provides for the consideration of the Senate amendment to H.R. 4 (Rescissions Act of 2025).",
          ),
          onJuly17("2026-07-08T19:34:37Z", reported),
        ]),
      ).toBe(reported);
    });

    it("leaves an ordinary summary alone", async () => {
      const body = "This bill requires an analysis of records.";
      expect(
        await summaryOf(`<p><strong>An Act</strong></p><p>${body}</p>`),
      ).toBe(body);
      expect(await summaryOf(`<p><em>${body}</em></p>`)).toBe(body);
    });
  });

  it("still returns [] for a genuine empty result (real 'no data' is not laundered into an error)", async () => {
    server.use(
      http.get("https://api.congress.gov/v3/bill/119/hr/7/text", () =>
        HttpResponse.json({}),
      ),
    );
    await expect(fetchAllTextVersions(119, "hr", 7)).resolves.toEqual([]);
  });
});
