import { expect, test } from "@playwright/test";

/**
 * Pages must fit a phone's screen. When something is wider than the screen the
 * whole page scrolls sideways and controls end up off the edge: in Dec 2026
 * the header pushed "Sign In" and the menu off every page.
 */

for (const width of [320, 360, 390]) {
  test.describe(`${width}px phone`, () => {
    test.use({
      isMobile: true,
      hasTouch: true,
      viewport: { width, height: 780 },
    });

    for (const path of ["/", "/bills", "/about", "/privacy", "/contact"]) {
      test(`${path} fits the screen`, async ({ page }) => {
        await page.goto(path);

        const header = page.locator("header").first();
        const signIn = header.getByRole("button", { name: "Sign In" });
        await expect(signIn).toBeVisible();
        for (const control of [
          signIn,
          header.getByRole("button", { name: "Menu" }),
        ]) {
          const box = await control.boundingBox();
          expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        }

        // Compared with the width we set, not innerWidth, which grows to fit
        // a page that's too wide.
        await page.evaluate(() => document.fonts.ready);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
      });
    }
  });
}
