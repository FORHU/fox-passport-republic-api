/**
 * Blocked days are a calendar of days, not moments: a Mayor blocks "Dec 5",
 * stored as midnight. So a booking is held up by one when any day it touches
 * is blocked, however late in that day it starts.
 *
 * Comparing the timestamps instead (`blocked >= start && blocked < end`) let a
 * booking that starts at 18:00 on a day blocked at 00:00 through, because the
 * blocked moment is before the start. Days are keyed the way the rest of the
 * booking code keys them (`dayKey`, the UTC date).
 */

export const dayKey = (d: Date): string => d.toISOString().split("T")[0];

/**
 * Whether any blocked day falls on a day of `start` up to `end`. `end` is the
 * moment the booking finishes, so one that ends exactly at midnight does not
 * touch the next day. A range that is empty or backwards still counts its
 * start day.
 */
export function blockedDayHitsRange(
  blocked: Date[],
  start: Date,
  end: Date,
): boolean {
  const first = dayKey(start);
  const last = dayKey(new Date(Math.max(end.getTime() - 1, start.getTime())));
  return blocked.some((d) => {
    const key = dayKey(d);
    return key >= first && key <= last;
  });
}

/**
 * A venue's weekly opening days (api#549), kept in `operatingHours.weekly`:
 * `{ mon: { open: "09:00", close: "22:00" }, sun: null, ... }`. A day with
 * hours is open, a day set to `null` is closed, a day left out is open, and
 * a venue with no `weekly` at all is open every day, as every venue was
 * before. Days are the UTC weekday, the way `dayKey` keys days.
 */
export const WEEKDAY_KEYS = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
] as const;

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** What is wrong with a `weekly` value, or null when it is fine. */
export function weeklyHoursProblem(weekly: unknown): string | null {
  if (weekly === undefined || weekly === null) return null;
  if (typeof weekly !== "object" || Array.isArray(weekly)) {
    return "Weekly hours must list the days of the week.";
  }
  for (const [day, hours] of Object.entries(weekly)) {
    if (!(WEEKDAY_KEYS as readonly string[]).includes(day)) {
      return `"${day}" is not a day of the week. Use ${WEEKDAY_KEYS.join(", ")}.`;
    }
    if (hours === null) continue;
    const h = hours as { open?: unknown; close?: unknown };
    if (
      typeof hours !== "object" ||
      typeof h.open !== "string" ||
      typeof h.close !== "string" ||
      !HHMM.test(h.open) ||
      !HHMM.test(h.close)
    ) {
      return `${day}: give open and close as HH:MM, or null when closed.`;
    }
    if (h.open >= h.close) return `${day}: it must open before it closes.`;
  }
  return null;
}

/** The weekdays (0 = Sunday) a venue's hours say it is closed. */
export function closedWeekdays(operatingHours: unknown): Set<number> {
  const closed = new Set<number>();
  const weekly = (operatingHours as { weekly?: unknown } | null)?.weekly;
  if (!weekly || typeof weekly !== "object") return closed;
  WEEKDAY_KEYS.forEach((key, i) => {
    if ((weekly as Record<string, unknown>)[key] === null) closed.add(i);
  });
  return closed;
}

/** Whether any day from `start` up to `end` falls on a closed weekday. */
export function closedDayHitsRange(
  closed: Set<number>,
  start: Date,
  end: Date,
): boolean {
  if (closed.size === 0) return false;
  const cursor = new Date(`${dayKey(start)}T00:00:00.000Z`);
  const last = dayKey(new Date(Math.max(end.getTime() - 1, start.getTime())));
  while (dayKey(cursor) <= last) {
    if (closed.has(cursor.getUTCDay())) return true;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return false;
}

/** The days in [from, to) that fall on a closed weekday, as `YYYY-MM-DD`. */
export function closedDayKeys(
  closed: Set<number>,
  from: Date,
  to: Date,
): string[] {
  const days: string[] = [];
  if (closed.size === 0) return days;
  const cursor = new Date(`${dayKey(from)}T00:00:00.000Z`);
  while (cursor < to) {
    if (cursor >= from || dayKey(cursor) === dayKey(from)) {
      if (closed.has(cursor.getUTCDay())) days.push(dayKey(cursor));
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}
