import { describe, expect, it } from "vitest";
import { safeNextPath } from "./safe-redirect";

describe("safeNextPath", () => {
  it.each(["/bills", "/bills/123?tab=votes#top", "/"])("keeps %s", (path) => {
    expect(safeNextPath(path)).toBe(path);
  });

  it.each([
    null,
    "",
    "bills",
    "@evil.com",
    "https://evil.com",
    "//evil.com",
    "/\\evil.com",
    "\\/evil.com",
    "/\t/evil.com",
    "/\n/evil.com",
    "/\r\\evil.com",
    "\t//evil.com",
    "/.//evil.com",
    "/%2F/evil.com",
  ])("never leaves the site for %j", (next) => {
    const here = "https://www.govroll.com";
    // Resolved the way a browser resolves a Location header.
    const target = new URL(safeNextPath(next), `${here}/auth/callback`);
    expect(target.origin).toBe(here);
  });
});
