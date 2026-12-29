import { describe, expect, it } from "vitest";
import {
  FORMER_CHAMBER,
  isFormerMember,
  isSittingMember,
  memberTitle,
  seatOf,
  SITTING_CHAMBERS,
} from "./member-status";

describe("member status", () => {
  it("tells sitting members from former ones, and keeps the seat of both", () => {
    for (const seat of SITTING_CHAMBERS) {
      expect(isSittingMember(seat)).toBe(true);
      expect(isFormerMember(seat)).toBe(false);
      expect(isSittingMember(FORMER_CHAMBER[seat])).toBe(false);
      expect(isFormerMember(FORMER_CHAMBER[seat])).toBe(true);
      expect(seatOf(FORMER_CHAMBER[seat])).toBe(seat);
    }
  });

  it("titles them", () => {
    expect(memberTitle("senator")).toBe("Sen.");
    expect(memberTitle("former_representative")).toBe("Former Rep.");
  });

  it("claims nothing about a value it doesn't know", () => {
    for (const other of ["vice president", "", null, undefined]) {
      expect(isSittingMember(other)).toBe(false);
      expect(isFormerMember(other)).toBe(false);
      expect(seatOf(other)).toBeNull();
      expect(memberTitle(other)).toBe("");
    }
  });
});
