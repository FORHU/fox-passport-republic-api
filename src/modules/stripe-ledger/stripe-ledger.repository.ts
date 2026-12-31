import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";

export interface Mismatch {
  problem:
    | "payment_not_recorded"
    | "payment_not_at_stripe"
    | "payment_amount_differs"
    | "payout_not_at_stripe"
    | "payout_amount_differs";
  reference: string;
  ours: Prisma.Decimal | null;
  stripe: Prisma.Decimal | null;
  at: Date;
}

/** Newer ones may not have been copied yet. */
const SETTLED = Prisma.sql`now() - interval '3 hours'`;

export default class StripeLedgerRepo {
  static async newest(): Promise<Date | null> {
    const { _max } = await prisma.stripeEntry.aggregate({
      _max: { createdAt: true },
    });
    return _max.createdAt;
  }

  /** All of them or none. Returns how many were new. */
  static async save(entries: Prisma.StripeEntryUncheckedCreateInput[]) {
    const { count } = await prisma.stripeEntry.createMany({
      data: entries,
      skipDuplicates: true,
    });
    return count;
  }

  /** What Stripe charged, by kind, in each currency it settled in. */
  static async costs(from: Date, to: Date) {
    const rows = await prisma.stripeEntry.groupBy({
      by: ["currency"],
      where: { createdAt: { gte: from, lt: to } },
      _sum: {
        processingCost: true,
        conversionCost: true,
        payoutCost: true,
        disputeCost: true,
        otherCost: true,
      },
      orderBy: { currency: "asc" },
    });
    return rows.map(({ currency, _sum }) => {
      const costs = Object.entries(_sum).map(
        ([kind, sum]) => [kind, sum ?? new Prisma.Decimal(0)] as const,
      );
      return {
        currency,
        ...(Object.fromEntries(
          costs.map(([kind, sum]) => [kind, sum.toFixed(2)]),
        ) as Record<keyof typeof _sum, string>),
        total: costs
          .reduce((all, [, sum]) => all.add(sum), new Prisma.Decimal(0))
          .toFixed(2),
      };
    });
  }

  /**
   * Where our records and Stripe's differ, newest first. Only from the first
   * copied movement on: what is older was never copied.
   */
  static mismatches(take: number): Promise<Mismatch[]> {
    return prisma.$queryRaw<Mismatch[]>`
      WITH since AS (SELECT MIN("createdAt") AS at FROM stripe_entries),
      charges AS (
        SELECT "paymentIntentId" AS ref, "sourceAmount" AS amount, "createdAt" AS at
          FROM stripe_entries
         WHERE type IN ('charge', 'payment') AND "paymentIntentId" IS NOT NULL
      ),
      transfers AS (
        SELECT "sourceId" AS ref, "sourceAmount" AS amount
          FROM stripe_entries WHERE type = 'transfer'
      ),
      ours AS (
        SELECT "providerReference" AS ref, amount, "createdAt" AS at
          FROM payments
         WHERE provider = 'stripe' AND "providerReference" LIKE 'pi\\_%'
           AND status IN ('paid', 'partially_refunded', 'refunded')
        UNION ALL
        SELECT "paymentIntentId", "pricePhp", "createdAt" FROM wallet_purchases
         WHERE "paymentIntentId" IS NOT NULL AND status = 'completed'
      ),
      known AS (
        SELECT ref FROM ours
        UNION SELECT "stripePaymentId" FROM bookings WHERE "stripePaymentId" IS NOT NULL
        UNION SELECT "deltaPaymentIntentId" FROM event_edit_proposals WHERE "deltaPaymentIntentId" IS NOT NULL
        UNION SELECT "stripePaymentId" FROM asset_bookings WHERE "stripePaymentId" IS NOT NULL
        UNION SELECT "stripePaymentId" FROM service_bookings WHERE "stripePaymentId" IS NOT NULL
        UNION SELECT "deltaPaymentIntentId" FROM booking_edit_requests WHERE "deltaPaymentIntentId" IS NOT NULL
      ),
      sent AS (
        SELECT "providerReference" AS ref,
               COALESCE("settledAmount", "payoutAmount") AS amount, "paidAt" AS at
          FROM payouts
         WHERE status = 'paid' AND "providerReference" IS NOT NULL
      )
      SELECT * FROM (
        SELECT 'payment_not_recorded' AS problem, c.ref AS reference,
               NULL::numeric AS ours, c.amount AS stripe, c.at
          FROM charges c
         WHERE c.at < ${SETTLED} AND NOT EXISTS (SELECT 1 FROM known k WHERE k.ref = c.ref)
        UNION ALL
        SELECT 'payment_not_at_stripe', o.ref, o.amount, NULL, o.at
          FROM ours o, since
         WHERE o.at >= since.at AND o.at < ${SETTLED}
           AND NOT EXISTS (SELECT 1 FROM charges c WHERE c.ref = o.ref)
        UNION ALL
        SELECT 'payment_amount_differs', o.ref, o.amount, c.amount, c.at
          FROM ours o JOIN charges c ON c.ref = o.ref
         WHERE o.amount <> c.amount
        UNION ALL
        SELECT 'payout_not_at_stripe', s.ref, s.amount, NULL, s.at
          FROM sent s, since
         WHERE s.at >= since.at AND s.at < ${SETTLED}
           AND NOT EXISTS (SELECT 1 FROM transfers t WHERE t.ref = s.ref)
        UNION ALL
        SELECT 'payout_amount_differs', s.ref, s.amount, t.amount, s.at
          FROM sent s JOIN transfers t ON t.ref = s.ref
         WHERE s.amount <> t.amount
      ) found
      ORDER BY at DESC
      LIMIT ${take}`;
  }
}
