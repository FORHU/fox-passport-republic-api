import {
  PayoutFailureReason,
  type PayoutSourceType,
  PayoutStatus,
  Prisma,
} from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

export interface DeductionOrder {
  /** What it is for: a second one with the same key is not recorded. */
  key: string;
  providerId: string;
  sourceType: PayoutSourceType;
  sourceId: string;
  amount: Prisma.Decimal;
  refundId?: string;
}

/** A part of a sent transfer that must be reversed at Stripe. */
export interface Reversal {
  deductionId: string;
  amount: Prisma.Decimal;
  transferId: string;
  currency: string;
  /** Asked before without an answer: it may have been made. */
  triedBefore: boolean;
}

export type Applied =
  | { kind: "none" }
  /** Nothing is left to pay. `sentMaybe`: an attempt may have sent it. */
  | { kind: "voided"; sentMaybe: boolean }
  | { kind: "reverse"; reversals: Reversal[] };

const ZERO = new Prisma.Decimal(0);

/** The ledger of what refunds take off payouts (api#928, api#929). */
export default class PayoutDeductionRepo {
  static async record(
    orders: DeductionOrder[],
    db: AppTransactionClient = prisma,
  ): Promise<void> {
    const data = orders
      .map((o) => ({ ...o, amount: o.amount.toDecimalPlaces(2) }))
      .filter((o) => o.amount.gt(0));
    if (data.length === 0) return;
    await db.payoutDeduction.createMany({ data, skipDuplicates: true });
  }

  /**
   * Takes what is still open off a payout, under its row lock. An unsent one is
   * lowered, and is `source_refunded` only once nothing is left. For a sent one
   * it says what to reverse, never past what the recipient still has.
   */
  static async apply(payoutId: string): Promise<Applied> {
    return prisma.$transaction(async (tx): Promise<Applied> => {
      await tx.$executeRaw`SELECT id FROM payouts WHERE id = ${payoutId} FOR UPDATE`;
      const payout = await tx.payout.findUnique({ where: { id: payoutId } });
      if (!payout) return { kind: "none" };
      const open = await tx.payoutDeduction.findMany({
        where: {
          sourceType: payout.sourceType,
          sourceId: payout.sourceId,
          providerId: payout.providerId,
          settledAt: null,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      if (open.length === 0) return { kind: "none" };
      const now = new Date();
      const settle = (ids: string[]) =>
        tx.payoutDeduction.updateMany({
          where: { id: { in: ids } },
          data: { settledAt: now },
        });

      if (payout.status === PayoutStatus.paid) {
        // Paid with no transfer id shouldn't happen: nothing to reverse.
        const transferId = payout.providerReference;
        let left = transferId
          ? payout.payoutAmount.sub(payout.reversedAmount)
          : ZERO;
        // Decided by an earlier try whose answer was lost: already spoken for.
        for (const d of open) left = left.sub(d.reverseAmount ?? 0);
        const reversals: Reversal[] = [];
        for (const d of open) {
          let amount = d.reverseAmount;
          if (!amount) {
            amount = Prisma.Decimal.max(0, Prisma.Decimal.min(d.amount, left));
            left = left.sub(amount);
          }
          if (amount.lte(0) || !transferId) {
            await settle([d.id]);
            continue;
          }
          await tx.payoutDeduction.update({
            where: { id: d.id },
            data: { reverseAmount: amount, reversalTriedAt: now },
          });
          reversals.push({
            deductionId: d.id,
            amount,
            transferId,
            currency: payout.currency,
            triedBefore: d.reversalTriedAt !== null,
          });
        }
        return reversals.length > 0
          ? { kind: "reverse", reversals }
          : { kind: "none" };
      }

      await settle(open.map((d) => d.id));
      // Voided before: it is never paid, so there is nothing more to take.
      if (payout.failureReason === PayoutFailureReason.source_refunded) {
        return { kind: "none" };
      }
      const left = open.reduce(
        (sum, d) => sum.sub(d.amount),
        payout.payoutAmount,
      );
      if (left.gt(0)) {
        await tx.payout.update({
          where: { id: payoutId },
          data: { payoutAmount: left },
        });
        return { kind: "none" };
      }
      await tx.payout.update({
        where: { id: payoutId },
        data: {
          status: PayoutStatus.failed,
          failureReason: PayoutFailureReason.source_refunded,
          failureMessage: "The booking line was cancelled or refunded",
        },
      });
      return { kind: "voided", sentMaybe: payout.transferAttempts > 0 };
    });
  }

  /** Records a reversal Stripe made, once, however often it is reported. */
  static async reversed(payoutId: string, r: Reversal): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const { count } = await tx.payoutDeduction.updateMany({
        where: { id: r.deductionId, settledAt: null },
        data: { settledAt: new Date() },
      });
      if (count === 0) return;
      await tx.payout.update({
        where: { id: payoutId },
        data: { reversedAmount: { increment: r.amount }, reversalError: null },
      });
    });
  }

  /** Stripe refused it for good: an admin settles it in Stripe. */
  static async refused(payoutId: string, r: Reversal, note: string) {
    await prisma.$transaction([
      prisma.payoutDeduction.updateMany({
        where: { id: r.deductionId, settledAt: null },
        data: { settledAt: new Date() },
      }),
      prisma.payout.update({
        where: { id: payoutId },
        data: { reversalError: note },
      }),
    ]);
  }

  /**
   * A transfer that went out with more than the payout was lowered to while it
   * was being sent: the payout is paid as sent, and the rest is taken back.
   * False when the payout is no longer waiting for this transfer.
   */
  static async paidMore(
    payoutId: string,
    transferId: string,
    sent: Prisma.Decimal,
  ): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM payouts WHERE id = ${payoutId} FOR UPDATE`;
      const payout = await tx.payout.findUnique({ where: { id: payoutId } });
      if (!payout || payout.status !== PayoutStatus.pending) return false;
      await tx.payout.update({
        where: { id: payoutId },
        data: {
          status: PayoutStatus.paid,
          payoutAmount: sent,
          providerReference: transferId,
          paidAt: new Date(),
          failureReason: null,
          failureMessage: null,
        },
      });
      await this.record(
        [
          {
            key: `sent-before-refund:${transferId}`,
            providerId: payout.providerId,
            sourceType: payout.sourceType,
            sourceId: payout.sourceId,
            amount: sent.sub(payout.payoutAmount),
          },
        ],
        tx,
      );
      return true;
    });
  }

  /** Payouts with something still to be taken off, oldest first. */
  static async payoutsWithOpen(take: number): Promise<string[]> {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT p.id
      FROM payout_deductions d
      JOIN payouts p
        ON p."sourceType" = d."sourceType"
       AND p."sourceId" = d."sourceId"
       AND p."providerId" = d."providerId"
      WHERE d."settledAt" IS NULL
      GROUP BY p.id
      ORDER BY MIN(d."createdAt")
      LIMIT ${take}`;
    return rows.map((r) => r.id);
  }
}
