/**
 * How many different cities a set of passport stamps covers (api#523).
 *
 * Reads each stamp's `locationCity` snapshot, so a Venue and a Place stamp in
 * the same city count once, and an edit of the Venue or Place later never
 * changes the count. Case and surrounding spaces don't make a new city: a
 * Venue's "Manila" and a Place's "manila " are the same one.
 */
export function distinctCityCount(cities: (string | null | undefined)[]) {
  return new Set(
    cities.map((c) => c?.trim().toLowerCase()).filter((c): c is string => !!c),
  ).size;
}
