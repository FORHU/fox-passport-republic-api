import { BookingStatus, RefundStatus } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { distinctCityCount } from "../../utils/stamp-cities";
import { REAL_BOOKING, REAL_STAMP } from "../../utils/seed-activity";

/** Bookings whose payment is confirmed and that were not cancelled. */
export const PAID_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.confirmed,
  BookingStatus.active,
  BookingStatus.completed,
];

/**
 * A booking counts as attended for held Tokens if it was checked in, or holds
 * a passport stamp (bookings stamped before api#522). Since api#522 a stamp is
 * one per event, so a second checked-in booking on an event has none; and an
 * admin's review settles attendance without one. Neither may keep Tokens held.
 */
const attendanceSelect = {
  id: true,
  checkedIn: true,
  stamps: { where: { forGuest: false }, select: { id: true }, take: 1 },
} as const;

const attendedOf = (r: {
  id: string;
  checkedIn: boolean;
  stamps: { id: string }[];
}) => ({ id: r.id, attended: r.checkedIn || r.stamps.length > 0 });

export interface MilestoneCounters {
  bookedEvents: number;
  attendedEvents: number;
  /** Different cities across Venue and Place stamps. */
  distinctCities: number;
  /** Different commercial Venues stamped. */
  distinctVenues: number;
  /** Different private Places stamped (api#523). */
  distinctPlaces: number;
  reviews: number;
  /** Whole pesos paid on attended bookings, minus successful refunds. */
  spendPhp: number;
}

export class MilestoneRepo {
  /** Active milestones with their tiers, in display order. */
  static async listActiveMilestones() {
    return prisma.milestone.findMany({
      where: { active: true },
      orderBy: { sortOrder: "asc" },
      include: { tiers: { orderBy: { tier: "asc" } } },
    });
  }

  /** Active challenges, in display order. */
  static async listActiveChallenges() {
    return prisma.challenge.findMany({
      where: { active: true },
      orderBy: { sortOrder: "asc" },
    });
  }

  /**
   * These milestones with their tiers, active or not. Switching a milestone off
   * stops it paying anyone new, but must not strand Tokens it already paid or
   * is holding: releasing and taking back follow the grant, not the switch.
   */
  static async listMilestonesByKeys(keys: string[]) {
    if (keys.length === 0) return [];
    return prisma.milestone.findMany({
      where: { key: { in: keys } },
      include: { tiers: { orderBy: { tier: "asc" } } },
    });
  }

  /** These challenges, active or not, for the same reason. */
  static async listChallengesByKeys(keys: string[]) {
    if (keys.length === 0) return [];
    return prisma.challenge.findMany({ where: { key: { in: keys } } });
  }

  /**
   * Everything a citizen's milestones count. "Attended" is a passport stamp,
   * which is written on check-in. Reading never changes anything.
   *
   * With `before`, counts only what existed before that instant: the baseline
   * that tier Tokens are measured from (see MILESTONES_LAUNCH_AT).
   */
  static async getCounters(
    userId: string,
    before?: Date,
  ): Promise<MilestoneCounters> {
    const earlier = before ? { createdAt: { lt: before } } : {};
    // Seeded activity never moves a milestone (api#524).
    const [bookedEvents, stamps] = await Promise.all([
      prisma.booking.count({
        where: {
          userId,
          status: { in: PAID_BOOKING_STATUSES },
          ...REAL_BOOKING,
          ...earlier,
        },
      }),
      prisma.passportStamp.findMany({
        where: {
          passport: { userId },
          forGuest: false,
          ...REAL_STAMP,
          ...earlier,
        },
        select: {
          bookingId: true,
          venueId: true,
          placeId: true,
          locationCity: true,
        },
      }),
    ]);

    // One stamp per experience, at a Venue or a Place (api#522, api#523):
    // cities count both; venues count Venues only; places count Places only.
    const attendedBookingIds = stamps.map((s) => s.bookingId);
    const distinctVenues = new Set(stamps.map((s) => s.venueId).filter(Boolean))
      .size;
    const distinctPlaces = new Set(stamps.map((s) => s.placeId).filter(Boolean))
      .size;
    const distinctCities = distinctCityCount(stamps.map((s) => s.locationCity));

    if (attendedBookingIds.length === 0) {
      return {
        bookedEvents,
        attendedEvents: 0,
        distinctCities,
        distinctVenues,
        distinctPlaces,
        reviews: 0,
        spendPhp: 0,
      };
    }

    const [reviews, paid, refunded] = await Promise.all([
      prisma.review.count({
        where: { userId, bookingId: { in: attendedBookingIds }, ...earlier },
      }),
      prisma.booking.aggregate({
        where: { id: { in: attendedBookingIds } },
        _sum: { totalAmount: true },
      }),
      prisma.refund.aggregate({
        where: {
          bookingId: { in: attendedBookingIds },
          status: RefundStatus.succeeded,
          ...earlier,
        },
        _sum: { amount: true },
      }),
    ]);

    const net =
      Number(paid._sum.totalAmount ?? 0) - Number(refunded._sum.amount ?? 0);

    return {
      bookedEvents,
      attendedEvents: attendedBookingIds.length,
      distinctCities,
      distinctVenues,
      distinctPlaces,
      reviews,
      spendPhp: Math.max(0, Math.floor(net)),
    };
  }

  /**
   * The citizen's paid bookings, oldest first, each with whether it was
   * attended (see `attendedOf`). The first N of these are the bookings behind
   * a "booked events" tier with target N.
   */
  static async listPaidBookings(
    userId: string,
  ): Promise<{ id: string; attended: boolean }[]> {
    const rows = await prisma.booking.findMany({
      where: { userId, status: { in: PAID_BOOKING_STATUSES }, ...REAL_BOOKING },
      select: attendanceSelect,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(attendedOf);
  }

  /**
   * The citizen's paid bookings created in [from, to), oldest first, each with
   * whether it was attended. The first N are the bookings behind a challenge
   * with target N.
   */
  static async listBookingsInWindow(
    userId: string,
    from: Date,
    to: Date,
  ): Promise<{ id: string; attended: boolean }[]> {
    const rows = await prisma.booking.findMany({
      where: {
        userId,
        status: { in: PAID_BOOKING_STATUSES },
        ...REAL_BOOKING,
        createdAt: { gte: from, lt: to },
      },
      select: attendanceSelect,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(attendedOf);
  }

  /** The tiers this citizen has been paid Tokens for, as "milestoneKey:tier". */
  static async listPaidTierRefs(userId: string): Promise<string[]> {
    return this.listPaidRefs(userId, "milestone_tier");
  }

  /** The challenge periods paid, as "challengeKey:periodStartISO". */
  static async listPaidChallengeRefs(userId: string): Promise<string[]> {
    return this.listPaidRefs(userId, "challenge_period");
  }

  private static async listPaidRefs(
    userId: string,
    action: string,
  ): Promise<string[]> {
    const events = await prisma.rewardEvent.findMany({
      where: { userId, action, coins: { gt: 0 } },
      select: { refId: true },
    });
    return events.map((e) => e.refId);
  }

  /**
   * Citizens whose milestone counts may have moved since [since]: a new stamp
   * or review, or a refund that changed. The nightly sweep reconciles these, so
   * a hook that was missed never loses a reward or keeps one that was refunded.
   */
  static async listUsersToReconcile(since: Date): Promise<string[]> {
    const [stamps, reviews, refunds] = await Promise.all([
      prisma.passportStamp.findMany({
        where: { createdAt: { gte: since } },
        select: { passport: { select: { userId: true } } },
      }),
      prisma.review.findMany({
        where: { createdAt: { gte: since } },
        select: { userId: true },
      }),
      prisma.refund.findMany({
        where: {
          updatedAt: { gte: since },
          status: RefundStatus.succeeded,
          booking: { isNot: null },
        },
        select: { booking: { select: { userId: true } } },
      }),
    ]);
    const ids = new Set<string>();
    for (const s of stamps) ids.add(s.passport.userId);
    for (const r of reviews) if (r.userId) ids.add(r.userId);
    for (const r of refunds) if (r.booking) ids.add(r.booking.userId);
    return [...ids];
  }

  /** Qualifying bookings created in [from, to). */
  static async countQualifyingBookings(
    userId: string,
    from: Date,
    to: Date,
  ): Promise<number> {
    return prisma.booking.count({
      where: {
        userId,
        status: { in: PAID_BOOKING_STATUSES },
        ...REAL_BOOKING,
        createdAt: { gte: from, lt: to },
      },
    });
  }
}

export default MilestoneRepo;
