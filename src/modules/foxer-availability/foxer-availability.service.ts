import { prisma } from "../../utils/prisma";
import { AppError, badRequest, notFound } from "../../utils/errors";
import { manilaDay } from "../../utils/manila-day";
import { bookingCache } from "../../utils/cache-namespaces";
import { announceToUser } from "../../infrastructure/socket/invalidate";
import {
  blockedDayKeys,
  dateOfKey,
  findBlockedRanges,
  findFoxerBookedDays,
} from "../availability/foxer-unavailability";
import { shiftDay } from "../availability/provider-schedule";
import FoxerAvailabilityRepo from "./foxer-availability.repository";

/** Longest single block: a year, so one tap can't close a calendar for good. */
export const MAX_BLOCK_DAYS = 366;
/** How far ahead the public calendar answers in one call. */
export const MAX_WINDOW_DAYS = 400;

const DAY_MS = 24 * 60 * 60 * 1000;
const todayKey = () => manilaDay(new Date());
const keyOf = (d: Date) => d.toISOString().slice(0, 10);
const spanDays = (from: string, to: string) =>
  Math.round((dateOfKey(to).getTime() - dateOfKey(from).getTime()) / DAY_MS) +
  1;

const toView = (r: {
  id: string;
  startDate: Date;
  endDate: Date;
  reason: string | null;
}) => ({
  id: r.id,
  startDate: keyOf(r.startDate),
  endDate: keyOf(r.endDate),
  reason: r.reason,
});

/**
 * A Provider or Event Foxer marking days they, as a person, can't be booked
 * (`FoxerUnavailability`), and the public calendar clients book against.
 * Dates are calendar days, `YYYY-MM-DD`, inclusive at both ends.
 */
export default class FoxerAvailabilitySvc {
  /** My blocked ranges from today on. */
  static async listMine(userId: string) {
    const ranges = await FoxerAvailabilityRepo.listForUser(
      userId,
      dateOfKey(todayKey()),
    );
    return { ranges: ranges.map(toView) };
  }

  /**
   * Blocks `startDate`..`endDate`. Refused over a day the Foxer is already
   * booked: a client holding that day would be left without them, so the
   * booking has to be cancelled or moved first. Ranges that overlap or touch
   * the new one are merged into it, so a person's rows never overlap.
   */
  static async block(
    userId: string,
    input: { startDate: string; endDate: string; reason?: string | null },
  ) {
    const { startDate, endDate } = input;
    if (endDate < startDate)
      throw badRequest("The end date can't be before the start date");
    // A day of slack: "today" for someone east of UTC is still yesterday here.
    if (startDate < shiftDay(todayKey(), -1))
      throw badRequest("Days in the past can't be blocked");
    if (spanDays(startDate, endDate) > MAX_BLOCK_DAYS)
      throw badRequest(`Block at most ${MAX_BLOCK_DAYS} days at a time`);

    const saved = await prisma.$transaction(async (tx) => {
      await FoxerAvailabilityRepo.lockUser(userId, tx);

      const booked = await findFoxerBookedDays(tx, userId, {
        start: dateOfKey(startDate),
        end: dateOfKey(shiftDay(endDate, 1)),
      });
      const clash = booked.find((d) => d >= startDate && d <= endDate);
      if (clash) {
        throw new AppError(
          `You're booked on ${clash}. Cancel or move that booking before blocking the day.`,
          409,
          "BOOKED_DAY",
        );
      }

      const touching = await FoxerAvailabilityRepo.findTouching(
        userId,
        dateOfKey(shiftDay(startDate, -1)),
        dateOfKey(shiftDay(endDate, 1)),
        tx,
      );
      const mergedStart = touching.reduce(
        (min, r) => (keyOf(r.startDate) < min ? keyOf(r.startDate) : min),
        startDate,
      );
      const mergedEnd = touching.reduce(
        (max, r) => (keyOf(r.endDate) > max ? keyOf(r.endDate) : max),
        endDate,
      );
      const reason =
        input.reason?.trim() || touching.find((r) => r.reason)?.reason || null;

      return FoxerAvailabilityRepo.replace(
        userId,
        touching.map((r) => r.id),
        {
          startDate: dateOfKey(mergedStart),
          endDate: dateOfKey(mergedEnd),
          reason,
        },
        tx,
      );
    });

    await this.afterChange(userId);
    return toView(saved);
  }

  /** Unblocks one of my ranges. */
  static async unblock(userId: string, id: string) {
    const { count } = await FoxerAvailabilityRepo.deleteOwn(userId, id);
    if (count === 0) throw notFound("Blocked range");
    await this.afterChange(userId);
  }

  /**
   * The days a client can't book `foxerId` from `from` to `to`: booked or
   * blocked, merged, without saying which — a client only needs to know the
   * day is taken. Defaults to today and a year ahead.
   */
  static async unavailableDates(foxerId: string, from?: string, to?: string) {
    const start = from && from > todayKey() ? from : todayKey();
    const end = to ?? shiftDay(start, 365);
    if (end < start) throw badRequest("`to` can't be before `from`");
    if (spanDays(start, end) > MAX_WINDOW_DAYS)
      throw badRequest(`Ask for at most ${MAX_WINDOW_DAYS} days at a time`);

    if (!(await FoxerAvailabilityRepo.userExists(foxerId)))
      throw notFound("Foxer");

    const window = {
      start: dateOfKey(start),
      end: dateOfKey(shiftDay(end, 1)),
    };
    const [booked, blocked] = await Promise.all([
      findFoxerBookedDays(prisma, foxerId, window),
      findBlockedRanges(prisma, foxerId, window.start, window.end),
    ]);
    const dates = new Set([
      ...booked.filter((d) => d >= start && d <= end),
      ...blockedDayKeys(blocked, { from: start, to: end }),
    ]);
    return { dates: [...dates].sort() };
  }

  /**
   * A package's calendar includes its Event Foxer's blocked days and is
   * cached, so it's cleared. `bookings` is the topic the web app maps to its
   * availability calendars and the creator calendar, so the Foxer's own
   * screens refresh live.
   */
  private static async afterChange(userId: string) {
    await bookingCache.invalidateAll();
    announceToUser(userId, "bookings");
  }
}
