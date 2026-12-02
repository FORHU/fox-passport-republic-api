import { prisma } from "../../utils/prisma";

/**
 * The shared seeded-activity check (api#524). The rule and the query filters
 * are in `src/utils/seed-activity.ts`.
 */
export class SeedRepo {
  /**
   * Whether this user's activity, or this booking, is real: the user is not a
   * seeded account and the booking (if any) is not a seeded one by a seeded
   * account. An unknown user or booking is not seeded: that is left to the
   * caller's own checks.
   */
  static async isRealActivity({
    userId,
    bookingId,
  }: {
    userId?: string;
    bookingId?: string;
  }): Promise<boolean> {
    const [user, booking] = await Promise.all([
      userId
        ? prisma.user.findUnique({
            where: { id: userId },
            select: { isSeed: true },
          })
        : null,
      bookingId
        ? prisma.booking.findUnique({
            where: { id: bookingId },
            select: { isSeed: true, user: { select: { isSeed: true } } },
          })
        : null,
    ]);
    if (user?.isSeed) return false;
    if (booking && (booking.isSeed || booking.user.isSeed)) return false;
    return true;
  }
}

export default SeedRepo;
