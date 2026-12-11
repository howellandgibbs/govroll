// @vitest-environment jsdom
/**
 * The reader's "Ask AI" buttons, with the real chat panel. Signed-out visitors
 * used to click them and get nothing: the panel's sign-up prompt rendered
 * inline, below the full text of the bill.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const auth = vi.hoisted(() => ({
  value: { user: null, authState: "signed-out" } as {
    user: { id: string } | null;
    authState: string;
  },
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth.value }));
vi.mock("@/hooks/use-address", () => ({ useAddress: () => ({ address: "" }) }));
vi.mock("@/components/auth/auth-modal", () => ({
  AuthModal: ({ open }: { open: boolean }) => (
    <div data-testid="auth-probe" data-open={String(open)} />
  ),
}));

import { ReaderInteractive } from "./reader-interactive";

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function renderReader() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <ReaderInteractive billId={1} outlineEntries={[]} congressGovUrl={null}>
        <p>Full text of the bill.</p>
      </ReaderInteractive>
    </QueryClientProvider>,
  );
}

/** The desktop floating button and the phone's bottom-bar button. */
const askAiButtons = () => screen.getAllByRole("button", { name: "Ask AI" });

beforeEach(() => {
  auth.value = { user: null, authState: "signed-out" };
  vi.stubGlobal("ResizeObserver", NoopObserver);
  vi.stubGlobal("IntersectionObserver", NoopObserver);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 404 })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("<ReaderInteractive> — Ask AI", () => {
  it.each([
    ["desktop", 0],
    ["phone", 1],
  ])("asks a signed-out visitor to sign in (%s)", async (_name, index) => {
    renderReader();
    expect(askAiButtons()).toHaveLength(2);
    expect(screen.queryByText(/ask questions about this bill/i)).toBeNull();

    fireEvent.click(askAiButtons()[index]);

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/ask questions about this bill/i);

    fireEvent.click(screen.getByRole("button", { name: "Sign in or sign up" }));
    expect(screen.getByTestId("auth-probe").dataset.open).toBe("true");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("doesn't ask someone to sign in while still checking if they are", async () => {
    auth.value = { user: null, authState: "loading" };
    renderReader();
    fireEvent.click(askAiButtons()[0]);
    await screen.findByRole("dialog");
    expect(screen.queryByRole("button", { name: /sign in/i })).toBeNull();
  });

  it("opens the chat for someone signed in", async () => {
    auth.value = { user: { id: "u1" }, authState: "signed-in" };
    renderReader();
    fireEvent.click(askAiButtons()[0]);
    await screen.findByRole("dialog");
    expect(screen.getByPlaceholderText("Ask a question…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /sign in/i })).toBeNull();
  });
});
