/**
 * What the site says about addresses, and about who hosts it, has to match what
 * the code does.
 */
import { readFileSync } from "node:fs";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AddressHero } from "@/components/address-hero";
import AboutPage from "../about/page";
import PrivacyPage from "./page";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const words = (page: ReactElement) =>
  renderToStaticMarkup(page)
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ");

const policy = words(<PrivacyPage />);

// What the policy calls each service, and where the code uses it. A service we
// stop using fails here too, so that it leaves the list.
it.each([
  ["Google Cloud", ".github/workflows/deploy.yml", "gcloud run deploy"],
  ["Cloudflare", "src/lib/edge-cache.ts", "Cloudflare-CDN-Cache-Control"],
  ["U.S. Census Bureau", "src/lib/civic-api.ts", "geocoding.geo.census.gov"],
  ["Geocodio", "src/lib/civic-api.ts", "api.geocod.io"],
  ["Photon", "src/components/address-autocomplete.tsx", "photon.komoot.io"],
])("lists %s, which the site uses", (service, file, use) => {
  expect(readFileSync(file, "utf8")).toContain(use);

  const list = policy.slice(
    policy.indexOf("Service providers"),
    policy.indexOf("Artificial intelligence"),
  );
  expect(list).toContain(service);
});

it("doesn't say the site runs on Vercel", () => {
  expect(policy).not.toContain("Vercel");
});

// The address goes to our server, which passes it on and holds it in memory.
it.each([
  ["the home page", words(<AddressHero />)],
  ["the about page", words(<AboutPage />)],
  ["the policy", policy],
])("%s says that an address leaves the device", (_, text) => {
  expect(text).toContain("to our server");
  expect(text).not.toMatch(
    /stays on your device|on your device only|never sent|when the request ends/i,
  );
});
