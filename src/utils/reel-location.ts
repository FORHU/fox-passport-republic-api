import { Country } from "country-state-city";
import { phProvinceOfCity } from "../modules/locations/ph-geo";

/**
 * Where a reel is, and how near that is to whoever is watching (api#646).
 * City, province and country only: never an address or coordinates.
 */
export interface ReelLocation {
  city: string | null;
  province: string | null;
  country: string | null;
}

/** Nearest first. */
export const NEARNESS = ["city", "province", "country", "elsewhere"] as const;
export type Nearness = (typeof NEARNESS)[number];

const plain = (value: string) =>
  value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

/** "City of Makati", "Makati City" and "Makati" are one city. */
const cityKey = (city: string) =>
  plain(city)
    .replace(/^city of /, "")
    .replace(/ city$/, "");

/** The ISO code, whether given the code or the name. */
export function countryCodeOf(country: string): string | null {
  const wanted = plain(country);
  const found = Country.getAllCountries().find(
    (c) => c.isoCode.toLowerCase() === wanted || plain(c.name) === wanted,
  );
  return found?.isoCode ?? null;
}

interface PlaceKeys {
  city: string | null;
  province: string | null;
  country: string | null;
}

function keysOf(at: ReelLocation): PlaceKeys {
  const country = at.country ? countryCodeOf(at.country) : null;
  const city = at.city ? cityKey(at.city) : null;
  // In the Philippines the city settles the province: phones and older rows
  // give a region ("Central Visayas"), a code, or nothing.
  const province =
    (country === "PH" && at.city ? phProvinceOfCity(at.city) : null) ??
    at.province;
  return { city, country, province: province ? plain(province) : null };
}

export function nearnessOf(
  reel: ReelLocation | null,
  viewer: ReelLocation,
): Nearness {
  if (!reel) return "elsewhere";
  const a = keysOf(reel);
  const b = keysOf(viewer);
  if (!a.country || a.country !== b.country) return "elsewhere";
  const sameProvince = !!a.province && a.province === b.province;
  // Two provinces can each have a "San Fernando".
  const otherProvince = !!a.province && !!b.province && !sameProvince;
  if (a.city && a.city === b.city && !otherProvince) return "city";
  return sameProvince ? "province" : "country";
}

type CityRow = {
  city: string | null;
  state: string | null;
  country: string | null;
} | null;

export interface LocatedPost {
  locationCity: string | null;
  locationProvince: string | null;
  locationCountry: string | null;
  venue: CityRow;
  event: {
    targetCity: string | null;
    targetState: string | null;
    targetCountry: string | null;
    place: CityRow;
    venueTransactions: { venue: CityRow }[];
  } | null;
}

/**
 * The linked event (its Place, else its venue, else its target city), then the
 * linked venue, then the city the poster picked.
 */
export function reelLocationOf(post: LocatedPost): ReelLocation | null {
  const { event } = post;
  const linked = event?.place ?? event?.venueTransactions[0]?.venue ?? null;
  const candidates: (ReelLocation | null)[] = [
    linked && {
      city: linked.city,
      province: linked.state,
      country: linked.country,
    },
    event && {
      city: event.targetCity,
      province: event.targetState,
      country: event.targetCountry,
    },
    post.venue && {
      city: post.venue.city,
      province: post.venue.state,
      country: post.venue.country,
    },
    {
      city: post.locationCity,
      province: post.locationProvince,
      country: post.locationCountry,
    },
  ];
  return candidates.find((c): c is ReelLocation => !!c?.city) ?? null;
}
