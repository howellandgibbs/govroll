import { ServerResponse } from "node:http";
import { CLOUDFLARE_CACHE_CONTROL, NO_STORE_CACHE_CONTROL } from "./edge-cache";

/**
 * Keep server errors out of Cloudflare's cache.
 *
 * next.config gives public pages cacheable headers before they render
 * (src/lib/edge-cache.ts), and Next keeps them when the render fails: with
 * the database down, a bill page answers 500 with `public, s-maxage=900`.
 * Cloudflare follows origin cache headers, so it could hold that error page
 * for the whole TTL after the database is back. Nothing in the App Router
 * can change response headers once a render has failed, so this rewrites
 * them at the last point they're writable: `writeHead`, which Node calls for
 * every response, implicit or explicit.
 *
 * On any 5xx: Cache-Control becomes Next's own no-store value unless it
 * already says no-store, and the CDN-targeted headers (which would override
 * it at Cloudflare) are removed. A page Cloudflare already holds can still
 * be served stale through the `stale-if-error` it was cached with.
 */

const INSTALLED = Symbol.for("govroll.noStoreOnServerError");

/** Headers a CDN reads in preference to Cache-Control. */
const TARGETED_CACHE_HEADERS = [
  CLOUDFLARE_CACHE_CONTROL.toLowerCase(),
  "cdn-cache-control",
];

type WriteHead = ServerResponse["writeHead"];
type PatchableProto = { writeHead: WriteHead; [INSTALLED]?: true };

function needsNoStore(value: unknown): boolean {
  const text = Array.isArray(value) ? value.join(",") : String(value ?? "");
  return !/\bno-store\b/i.test(text);
}

function makeUncacheable(res: ServerResponse, extra: unknown[]): void {
  if (needsNoStore(res.getHeader("cache-control"))) {
    res.setHeader("Cache-Control", NO_STORE_CACHE_CONTROL);
  }
  for (const name of TARGETED_CACHE_HEADERS) res.removeHeader(name);

  // writeHead(status, [message], headers) merges `headers` over the ones
  // already set, so cache headers passed there win; fix those too.
  for (const arg of extra) {
    if (!arg || typeof arg !== "object" || Array.isArray(arg)) continue;
    const headers = arg as Record<string, unknown>;
    for (const key of Object.keys(headers)) {
      const name = key.toLowerCase();
      if (TARGETED_CACHE_HEADERS.includes(name)) {
        delete headers[key];
      } else if (name === "cache-control" && needsNoStore(headers[key])) {
        headers[key] = NO_STORE_CACHE_CONTROL;
      }
    }
  }
}

export function installNoStoreOnServerErrors(
  proto: PatchableProto = ServerResponse.prototype as unknown as PatchableProto,
): void {
  if (proto[INSTALLED]) return;
  const writeHead = proto.writeHead;

  proto.writeHead = function (
    this: ServerResponse,
    statusCode: number,
    ...rest: unknown[]
  ) {
    if (statusCode >= 500) makeUncacheable(this, rest);
    return (writeHead as (...args: unknown[]) => ServerResponse).call(
      this,
      statusCode,
      ...rest,
    );
  } as WriteHead;

  proto[INSTALLED] = true;
}
