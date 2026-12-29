import { expect, test } from "@playwright/test";

/**
 * Smoke tests — just verify pages render without server errors.
 * Not meant to assert business logic; that's what unit tests are for.
 */

test("home page renders", async ({ page }) => {
  const response = await page.goto("/");
  expect(response?.status()).toBeLessThan(400);
  await expect(page).toHaveTitle(/govroll/i);
});

test("bills listing page renders", async ({ page }) => {
  const response = await page.goto("/bills");
  expect(response?.status()).toBeLessThan(400);
  // Either bill cards show up or the empty state does — both are valid.
  await expect(page.locator("main")).toBeVisible();
});

test("about page renders", async ({ page }) => {
  const response = await page.goto("/about");
  expect(response?.status()).toBeLessThan(400);
  await expect(page.locator("main")).toBeVisible();
});

test("privacy page renders", async ({ page }) => {
  const response = await page.goto("/privacy");
  expect(response?.status()).toBeLessThan(400);
});

test("contact page renders", async ({ page }) => {
  const response = await page.goto("/contact");
  expect(response?.status()).toBeLessThan(400);
});

test("each page gives its own address, not the home page's", async ({
  request,
}) => {
  /** Where a tag in the page points. */
  const paths = (html: string, tag: RegExp) =>
    [...html.matchAll(tag)].map((match) => new URL(match[1]).pathname);
  const canonical = /<link rel="canonical" href="([^"]+)"/g;

  for (const path of ["/", "/bills", "/about", "/contact"]) {
    const html = await (await request.get(path)).text();
    expect(paths(html, canonical)).toEqual([path]);
    expect(paths(html, /<meta property="og:url" content="([^"]+)"/g)).toEqual([
      path,
    ]);
    expect(html.match(/<meta property="og:image" /g)).toHaveLength(1);
  }

  const missing = await request.get("/no-such-page");
  expect(missing.status()).toBe(404);
  expect(paths(await missing.text(), canonical)).toEqual([]);
});
