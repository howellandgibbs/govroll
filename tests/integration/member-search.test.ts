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

  it("finds members by the name they go by, and still by the legal one", async () => {
    // As the roster has them, legal first name and all.
    await seedRepresentative({
      firstName: "Alejandro",
      lastName: "Padilla",
      nickname: "Alex",
      officialName: "Alex Padilla",
    });
    await seedRepresentative({
      firstName: "Joshua",
      lastName: "Hawley",
      nickname: "Josh",
      officialName: "Josh Hawley",
    });
    await seedRepresentative({
      firstName: "Margaret",
      lastName: "Hassan",
      nickname: "Maggie",
      officialName: "Margaret Wood Hassan",
    });

    expect(await search("Alex Padilla")).toEqual(["Alejandro Padilla"]);
    expect(await search("Josh Hawley")).toEqual(["Joshua Hawley"]);
    expect(await search("Maggie Hassan")).toEqual(["Margaret Hassan"]);
    expect(await search("maggie")).toEqual(["Margaret Hassan"]);
    expect(await search("Alejandro Padilla")).toEqual(["Alejandro Padilla"]);
    expect(await search("Margaret Wood Hassan")).toEqual(["Margaret Hassan"]);
  });

  it("finds members whose nickname the roster doesn't give", async () => {
    await seedRepresentative({
      firstName: "Christopher",
      lastName: "Coons",
      officialName: "Christopher A. Coons",
    });
    await seedRepresentative({
      firstName: "Valerie",
      lastName: "Hoyle",
      officialName: "Val T. Hoyle",
    });
    await seedRepresentative({
      firstName: "Andrew",
      lastName: "Ogles",
      officialName: "Andrew Ogles",
    });
    await seedRepresentative({
      firstName: "W.",
      lastName: "Steube",
      officialName: "W. Gregory Steube",
    });

    expect(await search("chris coons")).toEqual(["Christopher Coons"]);
    expect(await search("val hoyle")).toEqual(["Valerie Hoyle"]);
    expect(await search("andy ogles")).toEqual(["Andrew Ogles"]);
    expect(await search("greg steube")).toEqual(["W. Steube"]);
    // Both words have to be theirs.
    expect(await search("chris hoyle")).toEqual([]);
  });

  it("doesn't need the accents", async () => {
    await seedRepresentative({
      firstName: "Ben",
      lastName: "Luján",
      officialName: "Ben Ray Luján",
    });
    // Not given the other names yet.
    await seedRepresentative({ firstName: "Nydia", lastName: "Velázquez" });

    expect(await search("lujan")).toEqual(["Ben Luján"]);
    expect(await search("Ben Ray Lujan")).toEqual(["Ben Luján"]);
    expect(await search("Ben Ray Luján")).toEqual(["Ben Luján"]);
    expect(await search("nydia velazquez")).toEqual(["Nydia Velázquez"]);
  });

  it("puts a last name that starts with the search first, then a full name", async () => {
    await seedRepresentative({
      firstName: "Gregory",
      lastName: "Murphy",
      officialName: "Gregory F. Murphy",
    });
    await seedRepresentative({
      firstName: "Al",
      lastName: "Green",
      officialName: "Al Green",
    });
    await seedRepresentative({
      firstName: "Marjorie",
      lastName: "Greene",
      officialName: "Marjorie Taylor Greene",
    });
    await seedRepresentative({
      firstName: "Greta",
      lastName: "Adams",
      nickname: "Gree",
      officialName: "Greta Adams",
    });

    expect(await search("gree")).toEqual([
      "Al Green",
      "Marjorie Greene",
      "Greta Adams",
    ]);
  });
});
