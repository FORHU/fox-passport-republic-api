/**
 * Calendar days in the Philippines (UTC+8, no daylight saving), as
 * `YYYY-MM-DD`. Venues and Foxers are booked by the day on their own wall
 * calendar, so a booking from midnight on January 13 there is January 13,
 * though it is still January 12 in UTC (api#1006).
 *
 * A day stored on its own (a blocked day, a `@db.Date`) is UTC midnight, which
 * is 08:00 the same day in the Philippines, so it keeps its date here.
 */
const OFFSET_MS = 8 * 60 * 60 * 1000;

/** The Philippine calendar day of an instant. */
export function manilaDay(at: Date): string {
  return new Date(at.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Every Philippine day a range touches, in order. `end` is the moment it
 * finishes, so one that ends exactly at midnight doesn't touch the next day.
 * A range that ends where it starts is that one day; a backwards one is none.
 */
export function manilaDays(start: Date, end: Date): string[] {
  if (end < start) return [];
  const last = manilaDay(
    new Date(Math.max(end.getTime() - 1, start.getTime())),
  );
  const cursor = new Date(`${manilaDay(start)}T00:00:00.000Z`);
  const days: string[] = [];
  for (;;) {
    const key = cursor.toISOString().slice(0, 10);
    if (key > last) return days;
    days.push(key);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
}
