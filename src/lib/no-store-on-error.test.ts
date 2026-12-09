import { createServer, ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLOUDFLARE_CACHE_CONTROL,
  NO_STORE_CACHE_CONTROL,
  PAGE_CACHE,
} from "./edge-cache";
import { installNoStoreOnServerErrors } from "./no-store-on-error";

// Patch a subclass, not the global ServerResponse, so other tests in the
// worker see stock Node behaviour.
class TestResponse extends ServerResponse {}
installNoStoreOnServerErrors(
  TestResponse.prototype as unknown as Parameters<
    typeof installNoStoreOnServerErrors
  >[0],
);

let server: Server | undefined;

/** What next.config sets on a public page before it renders. */
function setPageCacheHeaders(res: ServerResponse) {
  for (const { key, value } of PAGE_CACHE) res.setHeader(key, value);
}

const PAGE_CACHE_CONTROL = PAGE_CACHE[0].value;

afterEach(async () => {
  await new Promise<void>((resolve) =>
    server ? server.close(() => resolve()) : resolve(),
  );
  server = undefined;
});

async function cacheControlFrom(
  handler: (res: ServerResponse) => void,
): Promise<{
  status: number;
  cacheControl: string | null;
  cloudflare?: string | null;
}> {
  server = createServer({ ServerResponse: TestResponse }, (_req, res) =>
    handler(res),
  );
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const response = await fetch(`http://127.0.0.1:${port}/`, {
    redirect: "manual",
  });
  await response.text();
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
    cloudflare: response.headers.get(CLOUDFLARE_CACHE_CONTROL),
  };
}

describe("installNoStoreOnServerErrors", () => {
  it("makes a public page's implicit 500 uncacheable", async () => {
    // How Next ends a failed page render: status + setHeader, then end().
    const result = await cacheControlFrom((res) => {
      setPageCacheHeaders(res);
      res.statusCode = 500;
      res.end("Internal Server Error");
    });
    expect(result).toEqual({
      status: 500,
      cacheControl: NO_STORE_CACHE_CONTROL,
      cloudflare: null,
    });
  });

  it("fixes a public header passed to writeHead itself", async () => {
    const result = await cacheControlFrom((res) => {
      res.writeHead(502, "Bad Gateway", {
        "cache-control": "public, max-age=600",
        "Cloudflare-CDN-Cache-Control": "max-age=600",
        "CDN-Cache-Control": "max-age=600",
      });
      res.end();
    });
    expect(result.cacheControl).toBe(NO_STORE_CACHE_CONTROL);
    expect(result.cloudflare).toBeNull();
  });

  it("covers 5xx that set no Cache-Control at all", async () => {
    const result = await cacheControlFrom((res) => {
      res.statusCode = 503;
      res.end();
    });
    expect(result.cacheControl).toBe(NO_STORE_CACHE_CONTROL);
  });

  it("leaves an existing no-store header alone", async () => {
    const result = await cacheControlFrom((res) => {
      res.writeHead(503, {
        "Cache-Control": "no-store",
        "Retry-After": "3600",
      });
      res.end();
    });
    expect(result.cacheControl).toBe("no-store");
  });

  it.each([200, 308, 404])(
    "leaves a %i response's header alone",
    async (status) => {
      const result = await cacheControlFrom((res) => {
        setPageCacheHeaders(res);
        res.statusCode = status;
        if (status === 308) res.setHeader("Location", "/elsewhere");
        res.end();
      });
      expect(result.cacheControl).toBe(PAGE_CACHE_CONTROL);
      expect(result.cloudflare).toBe(PAGE_CACHE[1].value);
    },
  );

  it("installs once", () => {
    const before = TestResponse.prototype.writeHead;
    installNoStoreOnServerErrors(
      TestResponse.prototype as unknown as Parameters<
        typeof installNoStoreOnServerErrors
      >[0],
    );
    expect(TestResponse.prototype.writeHead).toBe(before);
  });
});
