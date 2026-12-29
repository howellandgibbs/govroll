// @vitest-environment jsdom
/**
 * `<BillReader>` loading the rest of a long bill. The page server-renders
 * only the opening sections past FIRST_RENDER_TEXT_BUDGET; the client must
 * fetch the remainder once, append it in order, and recover from a failed
 * or misaligned fetch.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/bills/119/s/1-test-act/read",
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: Record<string, unknown>) => (
    <a href={String(href)} {...rest}>
      {children as React.ReactNode}
    </a>
  ),
}));
// The chat drawer pulls in auth, react-query and the AI SDK. Stand in a
// probe that shows the open state and section context it was handed.
vi.mock("@/components/chat/ai-chatbox", () => ({
  AiChatbox: ({
    controlledOpen,
    sectionContext,
  }: {
    controlledOpen?: boolean;
    sectionContext?: { sectionId: string; sectionPath: string[] } | null;
  }) => (
    <div
      data-testid="chat-probe"
      data-open={String(Boolean(controlledOpen))}
      data-section={sectionContext?.sectionId ?? ""}
      data-path={sectionContext?.sectionPath.join(" | ") ?? ""}
    />
  ),
}));

import { BillReader } from "./bill-reader";
import type {
  ReaderBillMeta,
  ReaderSection,
  ReaderStats,
  ReaderVersionMeta,
} from "./reader-types";

class NoopIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", NoopIntersectionObserver);
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  window.history.replaceState(null, "", "/bills/119/s/1-test-act/read");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BILL: ReaderBillMeta = {
  id: 7,
  billId: "senate_bill-1-119",
  title: "Test Act",
  headline: "Test Act",
  billType: "senate_bill",
  currentStatus: "introduced",
  statusHeadline: "Introduced in the Senate",
  statusDetail: "This bill was introduced in the Senate.",
  sponsor: null,
  displayNumber: "S. 1",
  congressLabel: "119th",
  detailHref: "/bills/119/s/1-test-act",
};

const VERSION: ReaderVersionMeta = {
  id: 11,
  versionCode: "is",
  versionType: "Introduced in Senate",
  versionDate: new Date("2025-01-03T00:00:00.000Z"),
  isSubstantive: true,
};

function sec(n: number): ReaderSection {
  return {
    heading: `Section ${n}. Part ${n}`,
    content: `Body of section ${n}.`,
    slug: `sec-${n}-part-${n}`,
    depth: 1,
  };
}

const ALL = [sec(1), sec(2), sec(3), sec(4)];
const STATS: ReaderStats = {
  sectionCount: 4,
  wordCount: 16,
  topLevelCount: 4,
};

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

function versionBody(sections: ReaderSection[], stats = STATS) {
  return {
    version: { ...VERSION, versionDate: VERSION.versionDate.toISOString() },
    stats,
    sections,
  };
}

function renderReader(initialSections: ReaderSection[], stats = STATS) {
  return render(
    <BillReader
      bill={BILL}
      initialVersion={VERSION}
      availableVersions={[]}
      initialSections={initialSections}
      initialStats={stats}
      latestVersionCode="is"
    />,
  );
}

describe("<BillReader> — rest of a long bill", () => {
  it("doesn't fetch when the server rendered every section", () => {
    renderReader(ALL);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByText(/Showing the first/)).toBeNull();
    expect(document.getElementById("sec-4-part-4")).not.toBeNull();
  });

  it("fetches the sections after the rendered ones and appends them", async () => {
    fetchMock.mockReturnValueOnce(jsonResponse(versionBody(ALL.slice(2))));
    renderReader(ALL.slice(0, 2));

    // The header describes the whole bill from the start.
    expect(screen.getByText(/^4 sections · 1 min read$/)).toBeTruthy();
    expect(screen.getByText(/Showing the first 2 of 4 sections/)).toBeTruthy();
    expect(document.getElementById("sec-3-part-3")).toBeNull();

    await waitFor(() =>
      expect(document.getElementById("sec-4-part-4")).not.toBeNull(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "/api/bills/7/text-versions/is?from=2",
    );
    const ids = Array.from(
      document.querySelectorAll("section.bill-prose-section"),
    ).map((el) => el.id);
    expect(ids).toEqual(ALL.map((s) => s.slug));
    // The outline follows the loaded sections.
    expect(
      document.querySelector(
        'nav[aria-label="Bill outline"] a[href="#sec-4-part-4"]',
      ),
    ).not.toBeNull();
    expect(screen.queryByText(/Showing the first/)).toBeNull();
  });

  it("offers a retry when the fetch fails", async () => {
    fetchMock
      .mockReturnValueOnce(jsonResponse({ error: "boom" }, 500))
      .mockReturnValueOnce(jsonResponse(versionBody(ALL.slice(2))));
    renderReader(ALL.slice(0, 2));

    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(document.getElementById("sec-3-part-3")).toBeNull();
    fireEvent.click(retry);

    await waitFor(() =>
      expect(document.getElementById("sec-4-part-4")).not.toBeNull(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(
      "/api/bills/7/text-versions/is?from=2",
    );
  });

  it("replaces every section when the stored text changed since render", async () => {
    // The page rendered 2 of 4; by fetch time the version has 5 sections,
    // so the indexes no longer line up and appending would misplace text.
    const changed = [...ALL, sec(5)];
    const changedStats = { ...STATS, sectionCount: 5, topLevelCount: 5 };
    fetchMock
      .mockReturnValueOnce(
        jsonResponse(versionBody(changed.slice(2), changedStats)),
      )
      .mockReturnValueOnce(jsonResponse(versionBody(changed, changedStats)));
    renderReader(ALL.slice(0, 2));

    await waitFor(() =>
      expect(document.getElementById("sec-5-part-5")).not.toBeNull(),
    );
    expect(fetchMock.mock.calls[1][0]).toBe("/api/bills/7/text-versions/is");
    const ids = Array.from(
      document.querySelectorAll("section.bill-prose-section"),
    ).map((el) => el.id);
    expect(ids).toEqual(changed.map((s) => s.slug));
  });
});

describe("<BillReader> — Ask AI about a section", () => {
  it("opens the chat with the section's heading path, looked up by slug", async () => {
    // The heading path is no longer written into the section markup; the
    // delegated click handler resolves it from the loaded sections, which
    // includes ones that arrived with the rest of the bill.
    fetchMock.mockReturnValueOnce(jsonResponse(versionBody(ALL.slice(2))));
    renderReader(ALL.slice(0, 2));
    await waitFor(() =>
      expect(document.getElementById("sec-4-part-4")).not.toBeNull(),
    );

    const button = document.querySelector(
      'button[data-section-ask-ai][data-section-slug="sec-4-part-4"]',
    ) as HTMLButtonElement;
    fireEvent.click(button);

    const probe = screen.getByTestId("chat-probe");
    expect(probe.dataset.open).toBe("true");
    expect(probe.dataset.section).toBe("sec-4-part-4");
    expect(probe.dataset.path).toBe("Section 4. Part 4");
  });
});
