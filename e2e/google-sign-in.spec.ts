import { expect, test } from "@playwright/test";

/**
 * Clicks "Continue with Google" on the live site and checks that Google's
 * sign-in page opens. It uses Google's real script on purpose: in Dec 2026
 * Google changed the markup of its button and sign-in stopped working with no
 * deploy on our side, which a mocked script can't notice.
 *
 * Runs daily and after each deploy (.github/workflows/sign-in-check.yml). By
 * hand: PLAYWRIGHT_BASE_URL=https://www.govroll.com npx playwright test google-sign-in
 */
test("Continue with Google opens Google's sign-in page", async ({ page }) => {
  test.skip(
    !process.env.PLAYWRIGHT_BASE_URL,
    "Google only serves its button to origins listed on the OAuth client, and localhost isn't one.",
  );

  await page.goto("/about");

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

  const popupPromise = page.waitForEvent("popup", { timeout: 20_000 });
  await googleButton.click({ timeout: 15_000 });
  const popup = await popupPromise;

  // The page that asks for an account. A bad client ID or an unlisted origin
  // lands on /signin/oauth/error instead.
  await expect(popup).toHaveURL(
    /^https:\/\/accounts\.google\.com\/.*\/signin\/identifier/,
    { timeout: 15_000 },
  );
});
