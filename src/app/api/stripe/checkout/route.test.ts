import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const createSession = vi.fn();
vi.mock("@/lib/stripe", () => ({
  getStripe: () => ({ checkout: { sessions: { create: createSession } } }),
}));

const { POST } = await import("./route");

// The request's origin on Cloud Run is the container's own address.
const checkout = (isRecurring: boolean) =>
  POST(
    new NextRequest("https://0.0.0.0:8080/api/stripe/checkout", {
      method: "POST",
      body: JSON.stringify({
        amountCents: 500,
        isRecurring,
        displayMode: "ANONYMOUS",
      }),
    }),
  );

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  createSession.mockResolvedValue({ url: "https://checkout.stripe.com/x" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it.each([
  ["one-time", false],
  ["monthly", true],
])("sends %s donors back to govroll.com", async (_name, isRecurring) => {
  expect((await checkout(isRecurring)).status).toBe(200);
  expect(createSession).toHaveBeenCalledWith(
    expect.objectContaining({
      success_url:
        "https://www.govroll.com/support/thank-you?session_id={CHECKOUT_SESSION_ID}",
      cancel_url: "https://www.govroll.com/support",
    }),
  );
});
