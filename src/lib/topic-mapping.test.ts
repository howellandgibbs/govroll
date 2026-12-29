import { describe, expect, it } from "vitest";
import {
  getTopicForPolicyArea,
  parsePolicyAreas,
  TOPICS,
} from "./topic-mapping";

describe("parsePolicyAreas", () => {
  it("doesn't split an area at the commas in its own name", () => {
    expect(parsePolicyAreas("Science, Technology, Communications")).toEqual([
      "Science, Technology, Communications",
    ]);
  });

  it("reads back what the topic buttons send", () => {
    for (const { policyAreas } of TOPICS) {
      expect(parsePolicyAreas(policyAreas.join(",")).sort()).toEqual(
        [...policyAreas].sort(),
      );
    }
  });

  it("finds no area in anything else", () => {
    expect(parsePolicyAreas("")).toEqual([]);
    expect(parsePolicyAreas("Technology")).toEqual([]);
  });
});

it("gives every policy area a topic", () => {
  const without = [
    "Agriculture and Food",
    "Animals",
    "Armed Forces and National Security",
    "Arts, Culture, Religion",
    "Civil Rights and Liberties, Minority Issues",
    "Commerce",
    "Congress",
    "Crime and Law Enforcement",
    "Economics and Public Finance",
    "Education",
    "Emergency Management",
    "Energy",
    "Environmental Protection",
    "Families",
    "Finance and Financial Sector",
    "Foreign Trade and International Finance",
    "Government Operations and Politics",
    "Health",
    "Housing and Community Development",
    "Immigration",
    "International Affairs",
    "Labor and Employment",
    "Law",
    "Native Americans",
    "Private Legislation",
    "Public Lands and Natural Resources",
    "Science, Technology, Communications",
    "Social Sciences and History",
    "Social Welfare",
    "Sports and Recreation",
    "Taxation",
    "Transportation and Public Works",
    "Water Resources Development",
  ].filter((area) => !getTopicForPolicyArea(area));
  expect(without).toEqual([]);
});
