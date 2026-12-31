import {
  PayoutSendOutcome,
  PayoutStatus,
  type PayoutSend,
} from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { settledPart, type Settlement } from "./settled-amount";

/**
 * How long one try holds a send: longer than the Stripe client's own timeout and
 * repeats together. After it, whoever asks next looks at Stripe first.
 */
const LEASE_MS = 10 * 60_000;
/** A payout nobody sent for this long was left by a process that stopped. */
const LEFT_BEHIND_MS = 10 * 60_000;

const lease = () => new Date(Date.now() + LEASE_MS);

/** The transfers FoxPassport asked Stripe for (api#934). */
export default class PayoutSendRepo {
  /** The send of a payout whose outcome isn't known yet, if any. */
  static async open(payoutId: string): Promise<PayoutSend | null> {
    return prisma.payoutSend.findFirst({ where: { payoutId, outcome: null } });
  }

  /**
   * Starts sending what the payout is now, read under its row lock: refunds
   * lower it under the same lock. Null when it is no longer waiting to be sent,
   * is on hold, or is being sent already.
   */
  static async start(
    payoutId: string,
    to: {
      destination: string;
      currency: string;
      sourceChargeId: string | null;
      settlement: Settlement | null;
    },
  ): Promise<{ send: PayoutSend; triedBefore: boolean } | null> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM payouts WHERE id = ${payoutId} FOR UPDATE`;
      const payout = await tx.payout.findUnique({ where: { id: payoutId } });
      if (!payout || payout.status !== PayoutStatus.pending) return null;
      const busy = await tx.payoutSend.count({
        where: { payoutId, outcome: null },
      });
      const held = await tx.payoutHold.count({
        where: {
          releasedAt: null,
          OR: [{ payoutId }, { userId: payout.providerId }],
        },
      });
      if (busy > 0 || held > 0 || payout.payoutAmount.lte(0)) return null;
      const { settlement, ...send } = to;
      const settled = {
        settledAmount:
          settlement &&
          settledPart(payout.payoutAmount, to.currency, settlement),
        settledCurrency: settlement?.currency ?? null,
      };
      // Less than a cent of what it settled at: nothing to send.
      if (settled.settledAmount?.lte(0)) return null;
      const attempt = payout.transferAttempts + 1;
      await tx.payout.update({
        where: { id: payoutId },
        data: {
          transferAttempts: attempt,
          currency: to.currency,
          ...settled,
        },
      });
      const made = await tx.payoutSend.create({
        data: {
          payoutId,
          idempotencyKey: `payout:${payoutId}:${attempt}`,
          amount: payout.payoutAmount,
          ...send,
          ...settled,
          leaseUntil: lease(),
        },
      });
      return { send: made, triedBefore: attempt > 1 };
    });
  }

  /** Takes over a send nobody holds any more. Null when someone does. */
  static async takeOver(id: string): Promise<PayoutSend | null> {
    const { count } = await prisma.payoutSend.updateMany({
      where: { id, outcome: null, leaseUntil: { lte: new Date() } },
      data: { leaseUntil: lease(), tries: { increment: 1 } },
    });
    return count > 0
      ? prisma.payoutSend.findUniqueOrThrow({ where: { id } })
      : null;
  }

  /** What became of it. Only the first answer counts. */
  static async close(
    id: string,
    outcome: PayoutSendOutcome,
    more: { transferId?: string; error?: string } = {},
  ): Promise<void> {
    await prisma.payoutSend.updateMany({
      where: { id, outcome: null },
      data: { outcome, closedAt: new Date(), ...more },
    });
  }

  /** No answer: it stays open, and the sweep asks again in a while. */
  static async unanswered(send: PayoutSend, error: string): Promise<void> {
    await prisma.payoutSend.updateMany({
      where: { id: send.id, outcome: null, tries: send.tries },
      data: { error, leaseUntil: lease() },
    });
  }

  /** Payouts whose send nobody finished, the longest waiting first. */
  static async unfinished(take: number): Promise<string[]> {
    const rows = await prisma.payoutSend.findMany({
      where: { outcome: null, leaseUntil: { lte: new Date() } },
      orderBy: { leaseUntil: "asc" },
      take,
      select: { payoutId: true },
    });
    return rows.map((r) => r.payoutId);
  }

  /**
   * Payouts recorded but not sent, without held ones: their protection period
   * is over (api#984), or a process stopped.
   */
  static async leftBehind(take: number): Promise<string[]> {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT p.id
        FROM payouts p
       WHERE p.status = ${PayoutStatus.pending}::"PayoutStatus"
         AND p."autoSend" = true AND p."payoutAmount" > 0
         AND p."updatedAt" <= ${new Date(Date.now() - LEFT_BEHIND_MS)}
         AND (p."eligibleAt" IS NULL OR p."eligibleAt" <= ${new Date()})
         AND NOT EXISTS (
           SELECT 1 FROM payout_holds h
            WHERE h."payoutId" = p.id AND h."releasedAt" IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM payout_holds h
            WHERE h."userId" = p."providerId" AND h."releasedAt" IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM payout_sends s
            WHERE s."payoutId" = p.id AND s.outcome IS NULL
         )
         AND NOT EXISTS (
           SELECT 1 FROM refund_reviews rr
           JOIN refunds r ON r.id = rr."refundId"
            WHERE rr."closedAt" IS NULL AND r.status = 'succeeded'::"RefundStatus"
              AND (
                (p."sourceType" = 'sponsorship'::"PayoutSourceType"
                  AND rr."sourceId" = p."sourceId")
                OR p."sourceId" = ANY(rr."bookingIds")
                OR p."sourceId" IN (
                  SELECT t.id FROM event_asset_transactions t
                   WHERE t."bookingId" = ANY(rr."bookingIds")
                  UNION ALL
                  SELECT t.id FROM event_service_transactions t
                   WHERE t."bookingId" = ANY(rr."bookingIds")
                  UNION ALL
                  SELECT t.id FROM event_venue_transactions t
                   WHERE t."bookingId" = ANY(rr."bookingIds")
                )
              )
         )
       ORDER BY p."updatedAt" ASC
       LIMIT ${take}`;
    return rows.map((r) => r.id);
  }
}
