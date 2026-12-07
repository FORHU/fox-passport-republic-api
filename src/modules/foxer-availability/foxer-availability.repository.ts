import { prisma, AppTransactionClient } from "../../utils/prisma";

type Db = AppTransactionClient | typeof prisma;

const RANGE_SELECT = {
  id: true,
  startDate: true,
  endDate: true,
  reason: true,
} as const;

/** `FoxerUnavailability` rows — always scoped to one user. */
export default class FoxerAvailabilityRepo {
  /** The user's ranges that end on or after `from` (and start on or before `to`). */
  static listForUser(userId: string, from: Date, to?: Date, db: Db = prisma) {
    return db.foxerUnavailability.findMany({
      where: {
        userId,
        endDate: { gte: from },
        ...(to ? { startDate: { lte: to } } : {}),
      },
      orderBy: { startDate: "asc" },
      select: RANGE_SELECT,
    });
  }

  /** Ranges that overlap or touch `start`..`end` (inclusive dates). */
  static findTouching(
    userId: string,
    dayBefore: Date,
    dayAfter: Date,
    db: Db = prisma,
  ) {
    return db.foxerUnavailability.findMany({
      where: {
        userId,
        startDate: { lte: dayAfter },
        endDate: { gte: dayBefore },
      },
      select: RANGE_SELECT,
    });
  }

  /** Takes the user-row lock booking checks take (AvailabilitySvc), so a
   * block and a booking for the same person can't pass each other. */
  static async lockUser(userId: string, tx: AppTransactionClient) {
    await tx.$executeRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
  }

  static async replace(
    userId: string,
    removeIds: string[],
    range: { startDate: Date; endDate: Date; reason: string | null },
    tx: AppTransactionClient,
  ) {
    if (removeIds.length > 0) {
      await tx.foxerUnavailability.deleteMany({
        where: { userId, id: { in: removeIds } },
      });
    }
    return tx.foxerUnavailability.create({
      data: { userId, ...range },
      select: RANGE_SELECT,
    });
  }

  /** Deletes one of the user's ranges; the count is 0 when it isn't theirs. */
  static deleteOwn(userId: string, id: string) {
    return prisma.foxerUnavailability.deleteMany({ where: { id, userId } });
  }

  static userExists(userId: string) {
    return prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
  }
}
