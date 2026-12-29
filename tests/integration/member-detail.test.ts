import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/representatives/[bioguideId]/route";
import { seedBill, seedRepresentative } from "./fixtures";

describe("GET /api/representatives/[bioguideId]", () => {
  it("counts every bill a member sponsored, however it spells their name", async () => {
    await seedRepresentative({
      bioguideId: "P000145",
      firstName: "Alejandro",
      lastName: "Padilla",
      state: "CA",
      chamber: "senator",
    });
    const padilla = {
      sponsor: "Sen. Padilla, Alex [D-CA]",
      sponsorBioguideId: "P000145",
    };
    await seedBill({ ...padilla, billId: "senate_bill-1-119" });
    await seedBill({
      ...padilla,
      billId: "senate_bill-1-118",
      congressNumber: 118,
    });
    await seedBill({
      sponsor: "Sen. Schiff, Adam B. [D-CA]",
      sponsorBioguideId: "S001150",
    });

    const res = await GET(new Request("http://localhost/"), {
      params: Promise.resolve({ bioguideId: "P000145" }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).sponsoredBillsCount).toBe(2);
  });
});
