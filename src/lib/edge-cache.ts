import type { NextConfig } from "next";
// Relative import: next.config.ts loads this file, and the "@/" alias isn't
// resolved there.
import { HAS_ADDRESS_COOKIE } from "./address-cookie";

/**
 * Cloudflare edge caching for public pages (wired into next.config.ts).
 *
 * Cloud Run's free tier runs out on egress first (~17 KB a page), and every
 * page view that reaches it also costs busy-seconds. Cloudflare serves cached
 * responses for free, and its cache rule honours `s-maxage`, so pages whose
 * HTML is the same for every visitor say so here.
 *
 * Why the HTML is shareable: no page reads the session, the user's votes or
 * their address on the server. The UI authenticates and loads per-user data
 * client-side through /api routes, and the proxy (the only code that refreshes
 * the Supabase session and so can send Set-Cookie) runs on /api only. The one
 * exception is `/`, which reads the address flag cookie to redirect returning
 * users; it is public only when that cookie is absent.
 *
 * Why next.config headers rather than ISR: a dynamic page keeps a
 * Cache-Control header set here instead of Next's `private, no-store`, and
 * Next does the same for prerendered pages, replacing their one-year
 * `s-maxage`. ISR would add an origin cache, but Cloud Run's filesystem is
 * memory (a crawler sweep of reader pages would grow it toward the 1 GiB
 * limit), its background regeneration runs after the response, when Cloud
 * Run throttles the CPU, and it sends a year-long `stale-while-revalidate`.
 *
 * Errors: Next keeps these headers on a failed render, so
 * src/lib/no-store-on-error.ts strips them from every 5xx.
 *
 * What stays private: RSC requests. Client-side navigations and prefetches
 * fetch the same URL with an `RSC: 1` header and an `_rsc` cache-busting
 * query, and Cloudflare ignores `Vary`. Marking only plain document requests
 * public keeps a flight payload from ever being cached under a page's URL,
 * and keeps HTML from being cached under an `_rsc` URL that a navigation
 * would fetch. Leaving the public header off isn't enough for prerendered
 * pages, where Next's default is a one-year `s-maxage` for either payload, so
 * MISMATCHED_REQUEST_RULES marks those requests no-store outright.
 */

type HeaderRule = Awaited<
  ReturnType<NonNullable<NextConfig["headers"]>>
>[number];
type RouteCondition = NonNullable<HeaderRule["missing"]>[number];

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type HeaderPair = HeaderRule["headers"][number];

/** Cloudflare's targeted cache header; it overrides Cache-Control there. */
export const CLOUDFLARE_CACHE_CONTROL = "Cloudflare-CDN-Cache-Control";

/**
 * The headers for a page Cloudflare may cache for `sMaxAge` seconds.
 *
 * Cache-Control: `public, max-age=0, s-maxage=N`. Browsers revalidate every
 * view (with Cloudflare, not Cloud Run); shared caches keep it N seconds.
 * This is what the Cloudflare cache rule honours today.
 *
 * Cloudflare-CDN-Cache-Control: the same lifetime plus serve-stale. Cloudflare
 * follows RFC 9111 here: `s-maxage` implies `proxy-revalidate`, so it ignores
 * `stale-while-revalidate` and `stale-if-error` written next to it in
 * Cache-Control. This header (Cloudflare-only, never forwarded to browsers)
 * carries them without `s-maxage`: after expiry Cloudflare serves the copy it
 * has and refreshes in the background, so visitors don't wait on a Cloud Run
 * cold start, and it keeps serving that copy while the origin returns 5xx.
 * Where Cloudflare doesn't read it, Cache-Control alone applies.
 */
export function edgeCacheHeaders({
  sMaxAge,
  staleWhileRevalidate,
}: {
  sMaxAge: number;
  staleWhileRevalidate: number;
}): HeaderPair[] {
  return [
    { key: "Cache-Control", value: `public, max-age=0, s-maxage=${sMaxAge}` },
    {
      key: CLOUDFLARE_CACHE_CONTROL,
      value: `max-age=${sMaxAge}, stale-while-revalidate=${staleWhileRevalidate}, stale-if-error=${DAY}`,
    },
  ];
}

/**
 * Pages showing ingest data. Votes, actions and momentum land hourly and
 * metadata every 2–3 hours (src/lib/cron-schedule.ts), so a page is at most
 * ~15 minutes behind the database once Cloudflare has it.
 */
export const PAGE_CACHE = edgeCacheHeaders({
  sMaxAge: 15 * MINUTE,
  staleWhileRevalidate: HOUR,
});

/**
 * The full-text reader. Text arrives with a new bill version (checked every
 * 2 hours) and rarely changes after, while the page is by far the heaviest:
 * up to ~40 MB of HTML (2.7 MB gzipped) for the largest bill.
 */
export const READER_CACHE = edgeCacheHeaders({
  sMaxAge: HOUR,
  staleWhileRevalidate: HOUR,
});

/** Next's own header for dynamic pages; used to pin it on prerendered ones. */
export const NO_STORE_CACHE_CONTROL =
  "private, no-cache, no-store, max-age=0, must-revalidate";

/**
 * A response to any of these requests isn't the shared HTML document, so it
 * never gets a public header. `rsc` and `_rsc` mark RSC navigations and
 * prefetches; `next-action` marks a Server Action (the app has none today).
 */
export const NOT_A_DOCUMENT_REQUEST: RouteCondition[] = [
  { type: "header", key: "rsc" },
  { type: "query", key: "_rsc" },
  { type: "header", key: "next-action" },
];

/**
 * Requests whose response doesn't match what Cloudflare would file it under:
 * a flight payload at a page's own URL (`rsc` without `_rsc`) or HTML at a
 * flight payload's URL (`_rsc` without `rsc`). Never shared, on any path.
 *
 * A request with both is left to Next: its URL is the payload's own, and Next
 * redirects when `_rsc` doesn't match the request's headers.
 */
export const MISMATCHED_REQUEST_RULES: HeaderRule[] = [
  {
    has: [{ type: "header" as const, key: "rsc" }],
    missing: [{ type: "query" as const, key: "_rsc" }],
  },
  {
    has: [{ type: "query" as const, key: "_rsc" }],
    missing: [{ type: "header" as const, key: "rsc" }],
  },
  { has: [{ type: "header" as const, key: "next-action" }] },
].map((conditions) => ({
  source: "/:path*",
  ...conditions,
  headers: [{ key: "Cache-Control", value: NO_STORE_CACHE_CONTROL }],
}));

/** Prerendered pages with no data: their HTML changes only on deploy. */
export const STATIC_CONTENT_PATHS = [
  "/about",
  "/about/how-congress-votes",
  "/contact",
  "/privacy",
  "/terms",
  "/support/terms",
] as const;

/**
 * Shells for sign-in, account and post-checkout flows. Their HTML holds no
 * user data, but nothing is gained by sharing it, and Next's default for a
 * prerendered page is a one-year `s-maxage`, which a wider Cloudflare rule
 * would honour. Pinning them to no-store keeps that from happening.
 */
export const NEVER_SHARED_PATHS = [
  "/account",
  "/auth/:path*",
  "/support/thank-you",
] as const;

function cacheRule(
  source: string,
  headers: HeaderPair[],
  extraMissing: RouteCondition[] = [],
): HeaderRule {
  return {
    source,
    missing: [...NOT_A_DOCUMENT_REQUEST, ...extraMissing],
    headers,
  };
}

/**
 * Pages deliberately left private (Next's default): `/support` and
 * `/made-possible-by` show donations soon after they happen and get little
 * traffic; legacy `/bills/<id>` redirects are rare; `/api/*` routes set their
 * own headers; the bill OG image sets its own week-long header.
 */
export const EDGE_CACHE_HEADER_RULES: HeaderRule[] = [
  // The hero is the same for everyone; returning users (flag cookie) get a
  // server redirect to /bills, which must not be cached for the others.
  cacheRule("/", PAGE_CACHE, [{ type: "cookie", key: HAS_ADDRESS_COOKIE }]),
  cacheRule("/bills", PAGE_CACHE),
  cacheRule("/bills/:congress/:chamber/:numberSlug", PAGE_CACHE),
  cacheRule("/bills/:congress/:chamber/:numberSlug/read", READER_CACHE),
  cacheRule("/representatives/:slug", PAGE_CACHE),
  ...STATIC_CONTENT_PATHS.map((path) => cacheRule(path, PAGE_CACHE)),
  ...NEVER_SHARED_PATHS.map((source) => ({
    source,
    headers: [{ key: "Cache-Control", value: NO_STORE_CACHE_CONTROL }],
  })),
  // Last, so they win over every rule above.
  ...MISMATCHED_REQUEST_RULES,
];
