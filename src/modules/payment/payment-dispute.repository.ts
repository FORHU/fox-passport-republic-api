import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";

/** Open or lost. An inquiry isn't a chargeback yet, and a won one is over. */
export const AGAINST_US = ["needs_response", "under_review", "lost"];
/** This many disputed payments of one person are worth a look. */
const REPEATED = 2;

export const PAYER = {
  invoice: { select: { payerId: true } },
  assetBooking: { select: { userId: true } },
  serviceBooking: { select: { userId: true } },
} satisfies Prisma.PaymentSelect;

export const payerOf = (
  payment: Prisma.PaymentGetPayload<{ select: typeof PAYER }>,
) =>
  payment.invoice?.payerId ??
  payment.assetBooking?.userId ??
  payment.serviceBooking?.userId ??
  null;

const present = (ids: (string | null)[]) => [
  ...new Set(ids.filter((id): id is string => !!id)),
];

export default class PaymentDisputeRepo {
  /** The Token or voice purchase a payment was for. */
  static purchaseOf(paymentIntentId: string) {
    return prisma.walletPurchase.findFirst({
      where: { paymentIntentId },
      select: { id: true, userId: true },
    });
  }

  static linkPurchase(
    paymentIntentId: string,
    purchase: { id: string; userId: string },
  ) {
    return prisma.paymentDispute.updateMany({
      where: { paymentIntentId, walletPurchaseId: null },
      data: { walletPurchaseId: purchase.id, payerId: purchase.userId },
    });
  }

  /** Of these people, or of everyone, who disputed several payments. */
  private static async repeatedPayers(among?: string[]) {
    if (among?.length === 0) return [];
    const rows = await prisma.$queryRaw<{ payerId: string }[]>`
      SELECT "payerId" FROM payment_disputes
      WHERE "payerId" IS NOT NULL
        AND status IN (${Prisma.join(AGAINST_US)})
        ${among ? Prisma.sql`AND "payerId" IN (${Prisma.join(among)})` : Prisma.empty}
      GROUP BY "payerId"
      HAVING COUNT(DISTINCT "stripeChargeId") >= ${REPEATED}`;
    return rows.map((r) => r.payerId);
  }

  private static async lossByPurchase(among?: string[]) {
    const rows = await prisma.walletLoss.groupBy({
      by: ["purchaseId"],
      where: among && { purchaseId: { in: among } },
      _sum: { amount: true },
      having: { amount: { _sum: { gt: 0 } } },
    });
    return new Map(
      rows.map((r) => [r.purchaseId, r._sum.amount ?? new Prisma.Decimal(0)]),
    );
  }

  /** Flagged, and assessed by nobody yet. */
  static async toReview(): Promise<Prisma.PaymentDisputeWhereInput> {
    const [payers, losses] = await Promise.all([
      this.repeatedPayers(),
      this.lossByPurchase(),
    ]);
    return {
      AND: [
        { status: { in: AGAINST_US } },
        { assessments: { none: {} } },
        {
          OR: [
            { payerId: { in: payers } },
            { walletPurchaseId: { in: [...losses.keys()] } },
          ],
        },
      ],
    };
  }

  /** What the admin list says about these disputes. */
  static async context(
    disputes: { payerId: string | null; walletPurchaseId: string | null }[],
  ) {
    const payerIds = present(disputes.map((d) => d.payerId));
    const purchaseIds = present(disputes.map((d) => d.walletPurchaseId));
    const [users, repeated, purchases, losses] = await Promise.all([
      prisma.user.findMany({
        where: { id: { in: payerIds } },
        select: { id: true, name: true },
      }),
      this.repeatedPayers(payerIds),
      prisma.walletPurchase.findMany({
        where: { id: { in: purchaseIds } },
        select: { id: true, kind: true, tokens: true, messages: true },
      }),
      this.lossByPurchase(purchaseIds),
    ]);
    return {
      payers: new Map(users.map((u) => [u.id, u])),
      repeated: new Set(repeated),
      purchases: new Map(purchases.map((p) => [p.id, p])),
      losses,
    };
  }
}
