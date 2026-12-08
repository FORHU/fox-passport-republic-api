import { prisma } from "../../utils/prisma";

/**
 * Admin pauses on sending money (api#609). Reads and writes `payout_holds`
 * only: a hold never touches a payout row.
 */
export default class PayoutHoldRepo {
  /** Whether a payout may not be sent now: it or its recipient is held. */
  static async isHeld(payoutId: string, providerId: string): Promise<boolean> {
    const count = await prisma.payoutHold.count({
      where: {
        releasedAt: null,
        OR: [{ payoutId }, { userId: providerId }],
      },
    });
    return count > 0;
  }

  /** The active holds touching these payouts or their recipients. */
  static async activeFor(payoutIds: string[], providerIds: string[]) {
    if (!payoutIds.length && !providerIds.length) return [];
    return prisma.payoutHold.findMany({
      where: {
        releasedAt: null,
        OR: [
          ...(payoutIds.length ? [{ payoutId: { in: payoutIds } }] : []),
          ...(providerIds.length ? [{ userId: { in: providerIds } }] : []),
        ],
      },
      select: {
        id: true,
        payoutId: true,
        userId: true,
        reason: true,
        placedAt: true,
        placedBy: { select: { id: true, name: true } },
      },
    });
  }

  static async place(data: {
    payoutId?: string;
    userId?: string;
    reason: string;
    placedById: string;
  }) {
    return prisma.payoutHold.create({ data });
  }

  /**
   * Releases the active hold on a payout or an account. Only an active hold
   * is touched, so releasing twice changes nothing; returns the released
   * hold, or null when there was none.
   */
  static async release(
    target: { payoutId: string } | { userId: string },
    releasedById: string,
    releaseNote: string | null,
  ) {
    const active = await prisma.payoutHold.findFirst({
      where: { ...target, releasedAt: null },
    });
    if (!active) return null;
    const { count } = await prisma.payoutHold.updateMany({
      where: { id: active.id, releasedAt: null },
      data: { releasedAt: new Date(), releasedById, releaseNote },
    });
    return count === 1 ? active : null;
  }

  /** Every hold, newest first, for the admin list. */
  static async list(params: { active: boolean; page: number; limit: number }) {
    const where = params.active ? { releasedAt: null } : {};
    const [holds, total] = await Promise.all([
      prisma.payoutHold.findMany({
        where,
        orderBy: { placedAt: "desc" },
        skip: (params.page - 1) * params.limit,
        take: params.limit,
        include: {
          payout: {
            select: {
              id: true,
              status: true,
              payoutAmount: true,
              providerId: true,
            },
          },
          account: { select: { id: true, name: true, email: true } },
          placedBy: { select: { id: true, name: true } },
          releasedBy: { select: { id: true, name: true } },
        },
      }),
      prisma.payoutHold.count({ where }),
    ]);
    return { holds, total };
  }

  static async findPayout(payoutId: string) {
    return prisma.payout.findUnique({
      where: { id: payoutId },
      select: { id: true, providerId: true, status: true },
    });
  }

  static async userExists(userId: string): Promise<boolean> {
    return (await prisma.user.count({ where: { id: userId } })) > 0;
  }

  /** Pending payouts that release could now send. */
  static async pendingPayoutIds(where: { id?: string; providerId?: string }) {
    const rows = await prisma.payout.findMany({
      where: { ...where, status: "pending" },
      select: { id: true, providerId: true },
    });
    return rows;
  }
}
