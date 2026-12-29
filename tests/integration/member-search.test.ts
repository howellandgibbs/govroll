import { describe, expect, it } from "vitest";
import { searchRepresentatives } from "@/lib/queries/representatives";
import { seedRepresentative } from "./fixtures";

const member = (firstName: string, lastName: string, chamber: string) =>
  seedRepresentative({ firstName, lastName, chamber });

const search = async (query: string, limit?: number) =>
  (await searchRepresentatives(query, limit)).map(
    (r) => `${r.firstName} ${r.lastName}`,
  );

describe("searchRepresentatives", () => {
  it("lists people who have left after everybody in office", async () => {
    await member("Lindsey", "Graham", "former_senator");
    await member("Darline", "Graham", "senator");
    await member("David", "Scott", "former_representative");
    await member("Austin", "Scott", "representative");
    await member("Tim", "Scott", "senator");
    // The nickname table also looks for "Robert Scott".
    await member("Robert", "Scott", "representative");

    expect(await search("graham")).toEqual([
      "Darline Graham",
      "Lindsey Graham",
    ]);
    expect(await search("lindsey graham")).toEqual(["Lindsey Graham"]);
    expect(await search("scott", 3)).toEqual([
      "Austin Scott",
      "Robert Scott",
      "Tim Scott",
    ]);
  });
});
