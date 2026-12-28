import { Prisma, Refund, RefundStatus } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { conflict } from "../../utils/errors";
import EventCancellationRepo from "../payment/event-cancellation.repository";
import RefundReviewRepo from "./refund-review.repository";

/**
 * Closes a failed refund that won't be sent: an admin decided it isn't owed.
 * One that is being sent settles by itself, so closing it here as well could
 * pay it twice (api#927).
 *
 * Its amount becomes 0, as nothing went back; `rejectedAmount` says what it
 * was for.
 */
export async function closeFailedRefund(
  id: string,
  reason: string,
): Promise<Refund> {
  const closed = await prisma.$transaction(async (tx) => {
    const refund = await tx.refund.findUnique({ where: { id } });
    if (!refund) throw new Error("Refund not found");
    if (refund.paymentId) {
      await tx.$executeRaw`SELECT id FROM payments WHERE id = ${refund.paymentId} FOR UPDATE`;
    }
    const wasStripes = refund.providerReference
      ? ` Stripe's failed refund: ${refund.providerReference}.`
      : "";
    const data: Prisma.RefundUpdateManyMutationInput = {
      status: RefundStatus.succeeded,
      nextAttemptAt: null,
      // Stripe can still tell us about the one that failed; it must not
      // reopen this.
      providerReference: null,
      reason,
      // Nothing went back: it takes nothing off payouts, and is still there to
      // be refunded another time (api#965).
      amount: 0,
      rejectedAmount: refund.amount,
      clawedBackAt: new Date(),
      lastError: `Rejected by an admin: ${refund.amount.toFixed(2)} was not sent.${wasStripes}`,
      supplierClawback: null,
      commissionClawback: null,
    };
    const { count } = await tx.refund.updateMany({
      where: {
        id,
        OR: [
          { status: RefundStatus.failed },
          // One of a payment that wasn't Stripe's can never be sent.
          {
            status: RefundStatus.pending,
            providerIntent: null,
            providerReference: null,
          },
        ],
      },
      data,
    });
    if (count === 0) {
      throw conflict(
        "This refund is already settled or on its way",
        "REFUND_NOT_FAILED",
      );
    }
    await RefundReviewRepo.close(
      { refundId: id },
      { decision: "rejected" },
      tx,
    );
    // It went through once, was taken off payouts, and failed after that.
    await tx.payoutDeduction.deleteMany({
      where: { refundId: id, settledAt: null, reversalTriedAt: null },
    });
    const taken = await tx.payoutDeduction.count({ where: { refundId: id } });
    if (taken > 0) {
      console.error(
        `[PAYMENT-ATTENTION] Refund ${id} was rejected after it was taken off a payout: that share is still owed to the payout's recipient`,
      );
    }
    // A cancellation took its Suppliers' payouts back with it, not per refund.
    if (refund.sendKey?.startsWith("event-cancel-")) {
      console.error(
        `[PAYMENT-ATTENTION] Refund ${id} of a cancelled event was rejected: its Supplier's payout was taken back with the cancellation, so decide who keeps the money`,
      );
    }
    return tx.refund.findUniqueOrThrow({ where: { id } });
  });
  await EventCancellationRepo.refundChanged(closed);
  return closed;
}
