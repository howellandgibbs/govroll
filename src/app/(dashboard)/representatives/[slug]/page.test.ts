import { describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: { representative: { findUnique } },
}));

const { generateMetadata } = await import("./page");

/** What search engines and shared links say about a member's page. */
async function describePage(member: object) {
  findUnique.mockResolvedValue({ district: null, ...member });
  const { title, description, openGraph } = await generateMetadata({
    params: Promise.resolve({ slug: "somebody" }),
  });
  expect(openGraph).toMatchObject({ title, description });
  return { title, description };
}

describe("a member page's title and description", () => {
  it("speaks of a sitting member in the present", async () => {
    expect(
      await describePage({
        firstName: "John",
        lastName: "Cornyn",
        party: "Republican",
        state: "TX",
        chamber: "senator",
      }),
    ).toEqual({
      title: "John Cornyn — Govroll",
      description:
        "See how John Cornyn (Republican-TX) votes in Congress and compare with public opinion.",
    });
  });

  it("doesn't say that somebody who has left still serves", async () => {
    expect(
      await describePage({
        firstName: "David",
        lastName: "Scott",
        party: "Democrat",
        state: "GA",
        district: "13",
        chamber: "former_representative",
      }),
    ).toEqual({
      title: "David Scott — Govroll",
      description:
        "Former U.S. Representative for the 13th district of Georgia. See how David Scott (Democrat-GA) voted in Congress and compare with public opinion.",
    });
  });

  it("copes with the row that has no state", async () => {
    const { description } = await describePage({
      firstName: "James David",
      lastName: "Vance",
      party: "Republican",
      state: "",
      chamber: "vice president",
    });
    expect(description).toBe(
      "See how James David Vance (Republican) voted in Congress and compare with public opinion.",
    );
  });
});
