import { describe, expect, it } from "vitest";
import { distinctCityCount } from "../src/utils/stamp-cities";

describe("distinctCityCount", () => {
  it("counts a city once, whatever its case or spacing", () => {
    expect(
      distinctCityCount(["Manila", "manila ", " MANILA", "Cebu City"]),
    ).toBe(2);
  });

  it("ignores missing and blank cities", () => {
    expect(distinctCityCount([null, undefined, "", "  ", "Davao"])).toBe(1);
  });
});
