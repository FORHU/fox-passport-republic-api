import { BookingStatus, Prisma, ReferralStatus } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { REAL_BOOKING } from "../../utils/seed-activity";

/** `Referral.voidReason` when either side's account was deleted (api#794). */
export const REFERRAL_VOID_ACCOUNT_DELETED = "account_deleted";

/** Letters and digits that cannot be misread: no 0, O, 1, I or L. */
export const REFERRAL_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const REFERRAL_CODE_LENGTH = 8;

/** Bookings whose payment is confirmed and that were not cancelled. */
const PAID_BOOKING_STATUSES: BookingStatus[] = [
  BookingStatus.confirmed,
  BookingStatus.active,
  BookingStatus.completed,
];

export class ReferralRepo {
  static async findCodeOf(userId: string): Promise<string | null> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { referralCode: true },
    });
    return user?.referralCode ?? null;
  }

  /**
   * Gives the account this code if it has none. False when it already had one
   * (a second request got there first); a code another account holds raises
   * Prisma's unique violation, and the caller tries a new one.
   */
  static async setCodeIfEmpty(userId: string, code: string): Promise<boolean> {
    const { count } = await prisma.user.updateMany({
      where: { id: userId, referralCode: null },
      data: { referralCode: code },
    });
    return count === 1;
  }

  /**
   * Whose code this is, or null. A deleted account's code takes no new
   * referrals (D3); referrals made before keep their record and rewards.
   */
  static async findOwnerOfCode(code: string): Promise<{ id: string } | null> {
    return prisma.user.findUnique({
      where: { referralCode: code, deletedAt: null },
      select: { id: true },
    });
  }

  static async findReferralOf(referredId: string) {
    return prisma.referral.findUnique({
      where: { referredId },
      select: { id: true, referrerId: true, status: true },
    });
  }

  static async create(data: {
    referrerId: string;
    referredId: string;
    code: string;
  }) {
    return prisma.referral.create({ data });
  }

  /** How many friends attached this person's code, and how many have paid out. */
  static async countFor(
    referrerId: string,
  ): Promise<{ referred: number; rewarded: number }> {
    const [referred, rewarded] = await Promise.all([
      prisma.referral.count({ where: { referrerId } }),
      prisma.referral.count({
        where: { referrerId, status: ReferralStatus.rewarded },
      }),
    ]);
    return { referred, rewarded };
  }

  static async hasPaidBooking(userId: string): Promise<boolean> {
    const found = await prisma.booking.findFirst({
      where: { userId, status: { in: PAID_BOOKING_STATUSES } },
      select: { id: true },
    });
    return found !== null;
  }

  /**
   * When an account is deleted (api#794): each pending referral it is part
   * of, as referrer or as friend, that can no longer be earned becomes void.
   *
   * Earned means the friend's first paid booking was attended (checked in,
   * or stamped), as the reward rule says. That happened before the deletion,
   * so the entitlement stands: the referral stays pending until Tokens are
   * paid. Rewarded and void referrals are history and are left alone, and so
   * is every referral between two other people. Returns how many were voided.
   */
  static async voidUnearnedForDeletedAccount(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<number> {
    const pending = await tx.referral.findMany({
      where: {
        status: ReferralStatus.pending,
        OR: [{ referrerId: userId }, { referredId: userId }],
      },
      select: { id: true, referredId: true },
    });
    if (pending.length === 0) return 0;
    const firstPaidBookings = await tx.booking.findMany({
      where: {
        ...REAL_BOOKING,
        userId: { in: pending.map((r) => r.referredId) },
        status: { in: PAID_BOOKING_STATUSES },
      },
      // Pick the first paid booking for each friend. A later attended booking
      // does not earn a referral whose first paid booking was not attended.
      orderBy: [{ userId: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      distinct: ["userId"],
      select: {
        userId: true,
        checkedIn: true,
        stamps: {
          where: { forGuest: false },
          select: { id: true },
          take: 1,
        },
      },
    });
    const earned = new Set(
      firstPaidBookings
        .filter((booking) => booking.checkedIn || booking.stamps.length > 0)
        .map((booking) => booking.userId),
    );
    const ids = pending
      .filter((r) => !earned.has(r.referredId))
      .map((r) => r.id);
    if (ids.length === 0) return 0;
    const { count } = await tx.referral.updateMany({
      where: { id: { in: ids }, status: ReferralStatus.pending },
      data: {
        status: ReferralStatus.void,
        voidReason: REFERRAL_VOID_ACCOUNT_DELETED,
      },
    });
    return count;
  }
}

export function isUniqueViolation(e: unknown): boolean {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"
  );
}

export default ReferralRepo;
