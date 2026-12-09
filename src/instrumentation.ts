/**
 * Runs once when the Next.js server starts, before it serves requests.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Public pages carry a Cloudflare-cacheable header from next.config;
    // make sure a failed render (5xx) never goes out with it.
    const { installNoStoreOnServerErrors } =
      await import("@/lib/no-store-on-error");
    installNoStoreOnServerErrors();
  }
}
