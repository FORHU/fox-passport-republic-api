import { prisma, AppTransactionClient } from "../../utils/prisma";
import { AppError } from "../../utils/errors";
import { dayKeys, findProviderEngagements } from "./provider-schedule";

/**
 * Days a Foxer has marked themselves unavailable, as a person
 * (`FoxerUnavailability`). A Provider Foxer can't be booked for any of their
 * services on those days, and an Event Foxer's packages and Match requests
 * can't take them. Calendar days, keyed the way the rest of the booking code
 * keys them (the Philippine date), so a booking at 18:00 on a blocked day is held up
 * by it just like one at 09:00.
 */

type Db = AppTransactionClient | typeof prisma;

export interface BlockedRange {
  id: string;
  startDate: Date;
  endDate: Date;
  reason: string | null;
}

/** `YYYY-MM-DD` → that day's UTC midnight, the shape a `@db.Date` round-trips as. */
export const dateOfKey = (key: string): Date =>
  new Date(`${key}T00:00:00.000Z`);

/** The Philippine days a booking from `start` to `end` touches; never empty. */
function bookingDays(start: Date, end: Date): string[] {
  const days = dayKeys(start, end);
  return days.length > 0 ? days : dayKeys(start, start);
}

/** `userId`'s blocked ranges that touch any day of `start`..`end`. */
export async function findBlockedRanges(
  db: Db,
  userId: string,
  start: Date,
  end: Date,
): Promise<BlockedRange[]> {
  const days = bookingDays(start, end);
  return db.foxerUnavailability.findMany({
    where: {
      userId,
      startDate: { lte: dateOfKey(days[days.length - 1]) },
      endDate: { gte: dateOfKey(days[0]) },
    },
    orderBy: { startDate: "asc" },
    select: { id: true, startDate: true, endDate: true, reason: true },
  });
}

/**
 * Every day the ranges cover, `YYYY-MM-DD`, sorted and without repeats —
 * clipped to `from`..`to` (inclusive keys) when given, so a long block doesn't
 * list days nobody asked about.
 */
export function blockedDayKeys(
  ranges: Pick<BlockedRange, "startDate" | "endDate">[],
  clip?: { from?: string; to?: string },
): string[] {
  const days = new Set<string>();
  for (const r of ranges) {
    // Both ends are inclusive dates (not moments), so walk them directly —
    // `dayKeys` would read an end at midnight as "the day before".
    const cursor = new Date(r.startDate);
    cursor.setUTCHours(0, 0, 0, 0);
    while (cursor.getTime() <= r.endDate.getTime()) {
      const key = cursor.toISOString().slice(0, 10);
      if (clip?.to && key > clip.to) break;
      if (!clip?.from || key >= clip.from) days.add(key);
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
  }
  return [...days].sort();
}

/**
 * Refuses a booking from `start` to `end` when `userId` has blocked any of its
 * days. Status 409 with the same code as every other booking clash
 * (`AVAILABILITY_CONFLICT`), so clients handle "that day is taken" one way.
 */
export async function assertFoxerNotBlocked(
  db: Db,
  userId: string,
  start: Date,
  end: Date,
  message = "This Foxer isn't available on one of those days",
): Promise<void> {
  const hits = await findBlockedRanges(db, userId, start, end);
  if (hits.length > 0)
    throw new AppError(message, 409, "AVAILABILITY_CONFLICT");
}

/**
 * Days `userId` is already booked, as a person, from `window.start` to
 * `window.end`:
 * - as a Provider: every live booking of any of their services, the same set
 *   the service calendar and the booking check use (`findProviderEngagements`);
 * - as an Event Foxer: events they run that a client has paid for (a
 *   confirmed or active booking), or is paying for right now (a pending
 *   booking still inside its 24-hour hold). Otherwise a day off could land
 *   on a checkout in progress, and checkout doesn't re-check days off. Once
 *   the hold runs out an abandoned checkout frees the day again.
 */
export async function findFoxerBookedDays(
  db: Db,
  userId: string,
  window: { start: Date; end: Date },
): Promise<string[]> {
  const [engagements, events] = await Promise.all([
    findProviderEngagements(db, userId, window),
    db.event.findMany({
      where: {
        organizerId: userId,
        eventStatus: { in: ["pending", "ongoing"] },
        startAt: { lt: window.end },
        endAt: { gt: window.start },
        bookings: {
          some: {
            OR: [
              { status: { in: ["confirmed", "active"] } },
              { status: "pending", expiresAt: { gt: new Date() } },
            ],
          },
        },
      },
      select: { startAt: true, endAt: true },
    }),
  ]);
  const days = new Set<string>();
  for (const e of engagements)
    bookingDays(e.start, e.end).forEach((d) => days.add(d));
  for (const e of events)
    bookingDays(e.startAt, e.endAt).forEach((d) => days.add(d));
  return [...days].sort();
}
