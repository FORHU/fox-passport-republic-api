import { PayoutStatus } from "@prisma/client";
import { prisma } from "../../utils/prisma";

/** Written when a reversal made in Stripe's dashboard is recorded. */
const BY_HAND = "stripe-reversal:";

const keyOf = (r: {
  providerId: string;
  sourceType: string;
  sourceId: string;
}) => `${r.providerId}:${r.sourceType}:${r.sourceId}`;

export default class SupplierBalanceRepo {
  /** Paid payouts with refunded money that hasn't come back, and why. */
  static async unreturned() {
    const parts = await prisma.payoutDeduction.findMany({
      where: {
        OR: [{ refusedNote: { not: null } }, { settledAt: null }],
        NOT: { key: { startsWith: BY_HAND } },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    if (parts.length === 0) return [];
    const sourceId = { in: [...new Set(parts.map((p) => p.sourceId))] };
    const [payouts, byHand] = await Promise.all([
      prisma.payout.findMany({
        where: { sourceId, status: PayoutStatus.paid },
        include: { providerUser: { select: { id: true, name: true } } },
      }),
      prisma.payoutDeduction.findMany({
        where: {
          sourceId,
          key: { startsWith: BY_HAND },
          refundId: null,
          amount: { gt: 0 },
        },
      }),
    ]);
    return payouts.map((payout) => {
      const mine = (d: (typeof parts)[number]) => keyOf(d) === keyOf(payout);
      return {
        payout,
        parts: parts.filter(mine),
        byHand: byHand.filter(mine),
      };
    });
  }
}
