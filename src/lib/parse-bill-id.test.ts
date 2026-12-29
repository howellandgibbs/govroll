import { describe, expect, it } from "vitest";
import { parseBillId, toBillId } from "./parse-bill-id";

describe("toBillId", () => {
  it("turns Congress.gov's names into ours, and back", () => {
    expect(toBillId("HR", "3684", 117)).toBe("house_bill-3684-117");
    expect(toBillId("sjres", 98, 119)).toBe("senate_joint_resolution-98-119");
    expect(parseBillId("house_bill-3684-117")).toEqual({
      congress: 117,
      apiBillType: "hr",
      billNumber: 3684,
    });
  });

  it("refuses a type we don't store", () => {
    expect(toBillId("PN", "12", 119)).toBeNull();
  });
});
