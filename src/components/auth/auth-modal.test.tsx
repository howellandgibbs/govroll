// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

const signInWithIdToken = vi.fn();
const signInWithOAuth = vi.fn();

vi.mock("@/lib/supabase/client", () => ({
  createSupabaseBrowserClient: () => ({
    auth: { signInWithIdToken, signInWithOAuth },
  }),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ signIn: vi.fn(), signUp: vi.fn() }),
}));

import { AuthModal } from "./auth-modal";

type GoogleId = NonNullable<Window["google"]>["accounts"]["id"];
const initialize = vi.fn<GoogleId["initialize"]>();

// Like Google's real script: the button is an iframe the page can't reach into.
function stubGoogleScript() {
  window.google = {
    accounts: {
      id: {
        initialize,
        renderButton: (parent) => {
          const iframe = document.createElement("iframe");
          iframe.title = "Sign in with Google Button";
          parent.appendChild(iframe);
        },
      },
    },
  };
}

const ourGoogleButton = () =>
  screen.queryByRole("button", { name: "Continue with Google" });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXT_PUBLIC_GOOGLE_CLIENT_ID", "test-client-id");
  signInWithIdToken.mockResolvedValue({ error: null });
  signInWithOAuth.mockResolvedValue({ data: {}, error: null });
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  delete window.google;
  document.head.innerHTML = "";
});

describe("AuthModal — Google sign-in", () => {
  it("puts Google's own button where people can click it", async () => {
    stubGoogleScript();
    render(<AuthModal open onOpenChange={vi.fn()} />);

    const button = await screen.findByTitle("Sign in with Google Button");
    for (
      let el: HTMLElement | null = button;
      el && el.getAttribute("role") !== "dialog";
      el = el.parentElement
    ) {
      expect(el).not.toHaveAttribute("aria-hidden", "true");
      expect(el).not.toHaveStyle({ pointerEvents: "none" });
      expect(el).not.toHaveStyle({ position: "fixed" });
    }
    // No look-alike of ours beside it that would have to forward clicks.
    await waitFor(() => expect(ourGoogleButton()).toBeNull());
  });

  it("doesn't start a redirect sign-in while Google's button loads", async () => {
    render(<AuthModal open onOpenChange={vi.fn()} />);
    // Google's script hasn't answered yet.
    expect(ourGoogleButton()).toBeDisabled();

    fireEvent.click(ourGoogleButton()!);
    expect(signInWithOAuth).not.toHaveBeenCalled();
  });

  it("offers the redirect when Google's script never answers", () => {
    vi.useFakeTimers();
    try {
      render(<AuthModal open onOpenChange={vi.fn()} />);
      act(() => vi.advanceTimersByTime(5_000));
      expect(ourGoogleButton()).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("trades Google's token for a session, with the matching nonce", async () => {
    stubGoogleScript();
    const onOpenChange = vi.fn();
    render(<AuthModal open onOpenChange={onOpenChange} />);
    await waitFor(() => expect(initialize).toHaveBeenCalled());

    const config = initialize.mock.calls[0][0];
    expect(config.client_id).toBe("test-client-id");
    config.callback({ credential: "google-id-token" });

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const { nonce, ...request } = signInWithIdToken.mock.calls[0][0];
    expect(request).toEqual({ provider: "google", token: "google-id-token" });
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(nonce),
    );
    expect(config.nonce).toBe(Buffer.from(digest).toString("hex"));
  });

  it("signs in by redirect when Google's script is blocked", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    render(<AuthModal open onOpenChange={vi.fn()} />);
    const script = document.querySelector('script[src*="gsi/client"]')!;
    fireEvent.error(script);
    await waitFor(() => expect(ourGoogleButton()).toBeEnabled());

    fireEvent.click(ourGoogleButton()!);
    await waitFor(() =>
      expect(signInWithOAuth).toHaveBeenCalledWith(
        expect.objectContaining({ provider: "google" }),
      ),
    );
  });

  it("says so when the redirect can't start", async () => {
    vi.stubEnv("NEXT_PUBLIC_GOOGLE_CLIENT_ID", "");
    signInWithOAuth.mockResolvedValue({
      data: {},
      error: { message: "Provider is disabled" },
    });
    render(<AuthModal open onOpenChange={vi.fn()} />);

    fireEvent.click(ourGoogleButton()!);
    expect(await screen.findByText("Provider is disabled")).toBeVisible();
  });
});
