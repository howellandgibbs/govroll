import { expect, test, type Page } from "@playwright/test";

/**
 * Clicks "Continue with Google" on the live site and checks that Google's
 * sign-in page opens. It uses Google's real script on purpose: in Dec 2026
 * Google changed the markup of its button and sign-in stopped working with no
 * deploy on our side, which a mocked script can't notice.
 *
 * Runs daily and after each deploy (.github/workflows/sign-in-check.yml). By
 * hand: PLAYWRIGHT_BASE_URL=https://www.govroll.com npx playwright test google-sign-in
 */
test.skip(
  !process.env.PLAYWRIGHT_BASE_URL,
  "Checks the live site: Google only serves its button to origins listed on the OAuth client (localhost isn't one), and only the live server has the container address the redirect check is about.",
);

/**
 * Every redirect sign-in, password reset and email confirmation returns through
 * these routes. In Dec 2026 they sent people to the server's own address,
 * https://0.0.0.0:8080. With no code they redirect the same way, to the home
 * page with an error, so this needs no account.
 */
for (const path of ["/auth/callback", "/auth/confirm"]) {
  test(`${path} sends people back to the site`, async ({
    request,
    baseURL,
  }) => {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(307);
    const target = new URL(response.headers().location, response.url());
    expect(target.origin).toBe(new URL(baseURL!).origin);
  });
}

test("Continue with Google opens Google's sign-in page", async ({ page }) => {
  // The query string skips Cloudflare's cache, which can hold the previous
  // build's page for a while after a deploy.
  await page.goto(`/about?sign-in-check=${Date.now()}`);

  // A click before the page is interactive does nothing, so retry it.
  const dialog = page.getByRole("dialog");
  await expect(async () => {
    await page
      .locator("header")
      .first()
      .getByRole("button", { name: "Sign In" })
      .click({ timeout: 1_000 });
    await expect(dialog).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });

  // Google's button, not our redirect button that stands in until it loads.
  const googleButton = dialog
    .frameLocator('iframe[src^="https://accounts.google.com/gsi/button"]')
    .getByRole("button", { name: /continue with google/i });

  // Google ignores clicks for about half a second after its button appears, so
  // click again if nothing opens, as a person would.
  let popup: Page | undefined;
  page.on("popup", (opened) => (popup = opened));
  await expect(async () => {
    await googleButton.click({ timeout: 5_000 });
    await expect.poll(() => popup, { timeout: 2_000 }).toBeDefined();
  }).toPass({ timeout: 20_000 });

  // The page that asks for an account. A bad client ID or an unlisted origin
  // lands on /signin/oauth/error instead.
  await expect(popup!).toHaveURL(
    /^https:\/\/accounts\.google\.com\/.*\/signin\/identifier/,
    { timeout: 15_000 },
  );
});
