import { beforeEach, describe, expect, it, vi } from "vitest";

const exchangeCodeForSession = vi.fn();
const verifyOtp = vi.fn();
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: async () => ({
    auth: {
      exchangeCodeForSession,
      verifyOtp,
      getUser: async () => ({
        data: { user: { user_metadata: { username: "Pat" } } },
      }),
    },
  }),
}));

const { GET: callback } = await import("./callback/route");
const { GET: confirm } = await import("./confirm/route");

// What `request.url` starts with on Cloud Run: the address the container
// listens on, not the one the visitor typed.
const CONTAINER = "https://0.0.0.0:8080";

/** Where a route sends the browser. Next's redirect() throws its target. */
async function redirectTarget(
  route: (request: Request) => Promise<Response | void>,
  path: string,
): Promise<string> {
  try {
    const response = await route(new Request(`${CONTAINER}${path}`));
    return response?.headers.get("location") ?? "(no redirect)";
  } catch (error) {
    const digest = (error as { digest?: string }).digest ?? "";
    if (digest.startsWith("NEXT_REDIRECT;")) return digest.split(";")[2];
    throw error;
  }
}

beforeEach(() => {
  exchangeCodeForSession.mockResolvedValue({ error: null });
  verifyOtp.mockResolvedValue({ error: null });
});

// In Dec 2026 these went to https://0.0.0.0:8080/, so Google, GitHub, password
// reset and email confirmation all ended on a page that can't load.
describe("auth redirects stay on the visitor's site", () => {
  it.each([
    ["sign-in", callback, "/auth/callback?code=x", "/"],
    [
      "sign-in with a next page",
      callback,
      "/auth/callback?code=x&next=/bills",
      "/bills",
    ],
    [
      "an off-site next page",
      callback,
      "/auth/callback?code=x&next=//evil.com",
      "/",
    ],
    [
      "password reset",
      callback,
      "/auth/callback?code=x&type=recovery",
      "/auth/update-password",
    ],
    [
      "a callback with no code",
      callback,
      "/auth/callback",
      "/?auth_error=true",
    ],
    [
      "email confirmation",
      confirm,
      "/auth/confirm?token_hash=x&type=email",
      "/",
    ],
    [
      "password reset by token",
      confirm,
      "/auth/confirm?token_hash=x&type=recovery",
      "/auth/update-password",
    ],
    [
      "a confirmation with no token",
      confirm,
      "/auth/confirm",
      "/?auth_error=true",
    ],
  ])("%s", async (_name, route, path, expected) => {
    expect(await redirectTarget(route, path)).toBe(expected);
  });

  it("a code Supabase rejects", async () => {
    exchangeCodeForSession.mockResolvedValue({ error: { message: "expired" } });
    expect(await redirectTarget(callback, "/auth/callback?code=x")).toBe(
      "/?auth_error=true",
    );
  });
});
