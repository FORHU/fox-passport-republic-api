import { describe, it, expect } from "vitest";
import {
  nearnessOf,
  reelLocationOf,
  LocatedPost,
} from "../src/utils/reel-location";

const at = (
  city: string | null,
  province: string | null,
  country = "Philippines",
) => ({ city, province, country });

describe("nearnessOf (api#646)", () => {
  const viewer = at("Cebu City", null, "PH");

  it("matches a city however it is written", () => {
    expect(nearnessOf(at("Cebu City", "Cebu"), viewer)).toBe("city");
    expect(nearnessOf(at("City of Cebu", null), viewer)).toBe("city");
  });

  it("works out the Philippine province from the city", () => {
    // A phone reports the region, not the province.
    const fromPhone = at("Cebu City", "Central Visayas", "PH");
    expect(nearnessOf(at("Toledo City", null), fromPhone)).toBe("province");
  });

  it("goes from province to country to elsewhere", () => {
    expect(nearnessOf(at("Toledo City", "Cebu"), viewer)).toBe("province");
    expect(nearnessOf(at("Baguio City", "Benguet"), viewer)).toBe("country");
    expect(nearnessOf(at("Tokyo", null, "Japan"), viewer)).toBe("elsewhere");
    expect(nearnessOf(null, viewer)).toBe("elsewhere");
  });

  it("uses the given province outside the Philippines", () => {
    const austin = at("Austin", "Texas", "US");
    const dallas = at("Dallas", "Texas", "United States");
    expect(nearnessOf(dallas, austin)).toBe("province");
  });

  it("keeps same-named cities in different provinces apart", () => {
    const viewerThere = at("Springfield", "Illinois", "US");
    expect(nearnessOf(at("Springfield", "Oregon", "US"), viewerThere)).toBe(
      "country",
    );
  });
});

describe("reelLocationOf (api#646)", () => {
  const none: LocatedPost = {
    locationCity: null,
    locationProvince: null,
    locationCountry: null,
    venue: null,
    event: null,
  };
  const chosen = {
    locationCity: "Davao City",
    locationProvince: null,
    locationCountry: "PH",
  };
  const row = (city: string) => ({
    city,
    state: null,
    country: "Philippines",
  });
  const event = {
    targetCity: "Iloilo City",
    targetState: null,
    targetCountry: "Philippines",
    place: null,
    venueTransactions: [] as { venue: ReturnType<typeof row> }[],
  };

  it("prefers the linked event, then venue, then the chosen city", () => {
    expect(reelLocationOf(none)).toBeNull();
    expect(reelLocationOf({ ...none, ...chosen })?.city).toBe("Davao City");
    expect(
      reelLocationOf({ ...none, ...chosen, venue: row("Cebu City") })?.city,
    ).toBe("Cebu City");
    expect(
      reelLocationOf({ ...none, venue: row("Cebu City"), event })?.city,
    ).toBe("Iloilo City");
    expect(
      reelLocationOf({
        ...none,
        event: { ...event, venueTransactions: [{ venue: row("Makati") }] },
      })?.city,
    ).toBe("Makati");
    expect(
      reelLocationOf({
        ...none,
        event: { ...event, place: row("Baguio City") },
      })?.city,
    ).toBe("Baguio City");
  });
});
