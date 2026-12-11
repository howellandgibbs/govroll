import { describe, expect, it } from "vitest";
// Next's own matchers, as its router uses them for next.config `headers()`
// (server/lib/router-utils/filesystem.js + resolve-routes.js), so these tests
// check what Next will actually do with the rules, not a re-implementation.
import { getPathMatch } from "next/dist/shared/lib/router/utils/path-match";
import { matchHas } from "next/dist/shared/lib/router/utils/prepare-destination";
import { modifyRouteRegex } from "next/dist/lib/redirect-status";
import nextConfig from "../../next.config";
import { HAS_ADDRESS_COOKIE } from "./address-cookie";
import {
  CLOUDFLARE_CACHE_CONTROL,
  EDGE_CACHE_HEADER_RULES,
  NO_STORE_CACHE_CONTROL,
  PAGE_CACHE,
  READER_CACHE,
} from "./edge-cache";

type Rule = (typeof EDGE_CACHE_HEADER_RULES)[number];

const CACHE_HEADERS = ["cache-control", CLOUDFLARE_CACHE_CONTROL.toLowerCase()];
const DETAIL = "/bills/119/hr/1-tax-cuts-and-jobs-act";
const READER = `${DETAIL}/read`;

async function configRules(): Promise<Rule[]> {
  return (await nextConfig.headers?.()) ?? [];
}

/** The rules next.config would apply to a request, in order. */
function matchingRules(
  rules: Rule[],
  url: string,
  headers: Record<string, string> = {},
): Rule[] {
  const { pathname, searchParams } = new URL(url, "http://localhost");
  const query = Object.fromEntries(searchParams);
  const req = {
    headers: Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
    ),
  };
  return rules.filter((rule) => {
    const match = getPathMatch(rule.source, {
      strict: true,
      removeUnnamedParams: true,
      regexModifier: (regex) => modifyRouteRegex(regex),
    });
    if (match(pathname) === false) return false;
    // @ts-expect-error -- matchHas only reads req.headers
    return matchHas(req, query, rule.has, rule.missing) !== false;
  });
}

/**
 * The cache headers next.config would set (a later rule overwrites an
 * earlier one's header, as in Next). Empty: Next's own default applies.
 */
function cacheHeadersFor(
  rules: Rule[],
  url: string,
  headers?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rule of matchingRules(rules, url, headers)) {
    for (const { key, value } of rule.headers) {
      if (CACHE_HEADERS.includes(key.toLowerCase())) {
        out[key.toLowerCase()] = value;
      }
    }
  }
  return out;
}

function asMap(pairs: { key: string; value: string }[]) {
  return Object.fromEntries(pairs.map((h) => [h.key.toLowerCase(), h.value]));
}

describe("edge cache headers", () => {
  it("are wired into next.config alongside the security headers", async () => {
    const rules = await configRules();
    expect(rules).toEqual(expect.arrayContaining(EDGE_CACHE_HEADER_RULES));
    expect(rules[0].source).toBe("/:path*");
    expect(rules[0].headers.map((h) => h.key)).toContain(
      "Strict-Transport-Security",
    );
  });

  it.each([
    ["/", PAGE_CACHE],
    ["/bills", PAGE_CACHE],
    ["/bills?chamber=house&sortBy=latest", PAGE_CACHE],
    [DETAIL, PAGE_CACHE],
    // Non-canonical form: the page 308s to the canonical URL.
    ["/bills/119/HR/1", PAGE_CACHE],
    [READER, READER_CACHE],
    ["/representatives/nancy-pelosi", PAGE_CACHE],
    ["/about", PAGE_CACHE],
    ["/about/how-congress-votes", PAGE_CACHE],
    ["/privacy", PAGE_CACHE],
    ["/terms", PAGE_CACHE],
    ["/contact", PAGE_CACHE],
    ["/support/terms", PAGE_CACHE],
  ])("marks a document request for %s public", async (url, expected) => {
    expect(cacheHeadersFor(await configRules(), url)).toEqual(asMap(expected));
  });

  it("keeps the home page private for returning users, who are redirected", async () => {
    const rules = await configRules();
    expect(
      cacheHeadersFor(rules, "/", {
        cookie: `other=x; ${HAS_ADDRESS_COOKIE}=1`,
      }),
    ).toEqual({});
  });

  const RSC_PATHS = [
    "/",
    "/bills",
    DETAIL,
    READER,
    "/representatives/x",
    "/about",
    "/made-possible-by",
  ];

  it.each([
    ["navigation", { RSC: "1", "Next-Router-State-Tree": "%5B%5D" }],
    ["prefetch", { RSC: "1", "Next-Router-Prefetch": "1" }],
  ])("leaves a client-side %s to Next", async (_label, headers) => {
    const rules = await configRules();
    for (const path of RSC_PATHS) {
      expect(cacheHeadersFor(rules, `${path}?_rsc=1a2b3`, headers)).toEqual({});
    }
  });

  // Next gives a prerendered page's HTML and flight payload a year-long
  // s-maxage, so "no header from us" would still let Cloudflare keep one under
  // the other's URL. These have to say no-store.
  it.each([
    ["RSC header without _rsc", { RSC: "1" }, ""],
    ["RSC header with an empty _rsc", { RSC: "1" }, "?_rsc"],
    ["RSC header with another query", { RSC: "1" }, "?utm_source=linkedin"],
    ["_rsc query without RSC header", {}, "?_rsc=1a2b3"],
    ["server action", { "Next-Action": "abc123" }, ""],
  ])(
    "forbids caching a mismatched request (%s)",
    async (_label, headers, search) => {
      const rules = await configRules();
      for (const path of RSC_PATHS) {
        expect(cacheHeadersFor(rules, `${path}${search}`, headers)).toEqual({
          "cache-control": NO_STORE_CACHE_CONTROL,
        });
      }
    },
  );

  it.each([
    // Per-user API data, and API routes that set their own headers.
    "/api/user/voted-bills",
    "/api/votes/123/user",
    "/api/congress/status",
    // Set their own week-long header; a 4th path segment.
    `${DETAIL}/opengraph-image-12b732`,
    // Live donation data, deliberately left private.
    "/support",
    "/made-possible-by",
    // Legacy redirects (1–2 segments) and unknown paths.
    "/bills/4521",
    "/bills/4521/read",
    "/no-such-page",
    "/sitemap.xml",
    "/_next/static/chunks/main.js",
  ])("leaves %s to its own or Next's header", async (url) => {
    expect(cacheHeadersFor(await configRules(), url)).toEqual({});
  });

  it.each([
    "/account",
    "/auth/update-password",
    "/auth/callback?code=x",
    "/support/thank-you?session_id=cs_test_1",
  ])("pins %s to no-store", async (url) => {
    expect(cacheHeadersFor(await configRules(), url)).toEqual({
      "cache-control": NO_STORE_CACHE_CONTROL,
    });
  });

  it("never lets two cache rules match the same request", async () => {
    const rules = await configRules();
    for (const url of [
      "/",
      "/bills",
      DETAIL,
      READER,
      "/representatives/x",
      "/about",
      "/account",
      "/auth/x",
      "/support/thank-you",
    ]) {
      const cacheRules = matchingRules(rules, url).filter((r) =>
        r.headers.some((h) => CACHE_HEADERS.includes(h.key.toLowerCase())),
      );
      expect(cacheRules.length).toBeLessThanOrEqual(1);
    }
  });

  it("caches briefly at the edge and never in the browser", () => {
    let publicRules = 0;
    for (const rule of EDGE_CACHE_HEADER_RULES) {
      const headers = asMap(rule.headers);
      const cc = headers["cache-control"];
      if (!cc.startsWith("public")) continue;
      publicRules++;

      // Browsers: always revalidate. Cloudflare: s-maxage. No serve-stale
      // here — beside s-maxage Cloudflare ignores it, and browsers would not.
      expect(cc).toMatch(/^public, max-age=0, s-maxage=\d+$/);
      const sMaxAge = Number(/s-maxage=(\d+)/.exec(cc)?.[1]);
      // Ingest lands hourly; deploys replace the JS chunks cached HTML
      // points at. Neither tolerates a long edge lifetime.
      expect(sMaxAge).toBeGreaterThan(0);
      expect(sMaxAge).toBeLessThanOrEqual(3600);

      // Cloudflare's own header: same lifetime, plus bounded serve-stale.
      const cf = headers[CLOUDFLARE_CACHE_CONTROL.toLowerCase()];
      expect(cf).toMatch(
        new RegExp(
          `^max-age=${sMaxAge}, stale-while-revalidate=\\d+, stale-if-error=\\d+$`,
        ),
      );
      expect(cf).not.toContain("s-maxage");
      const swr = Number(/stale-while-revalidate=(\d+)/.exec(cf)?.[1]);
      expect(swr).toBeLessThanOrEqual(3600);

      // Every public rule must exclude RSC and action requests.
      expect(rule.missing).toEqual(
        expect.arrayContaining([
          { type: "header", key: "rsc" },
          { type: "query", key: "_rsc" },
          { type: "header", key: "next-action" },
        ]),
      );
    }
    expect(publicRules).toBeGreaterThan(0);
  });
});
