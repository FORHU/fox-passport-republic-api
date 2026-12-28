import { Prisma, Refund, RefundStatus } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { conflict } from "../../utils/errors";
import { roomLeft } from "./refund-room";
import RefundReviewRepo from "./refund-review.repository";

/**
 * Closes a refund that won't be sent: the client got the money another way
 * (`given`), or an admin decided it isn't owed. One that is being sent settles
 * by itself, so closing it here as well could pay it twice (api#927).
 *
 * What already went back in another refund is taken off this one, down to
 * zero: counted here too, it would hold back money that is still owed.
 */
export async function closeFailedRefund(
  id: string,
  how: { given: boolean; reason?: string },
): Promise<Refund> {
  return prisma.$transaction(async (tx) => {
    const refund = await tx.refund.findUnique({ where: { id } });
    if (!refund) throw new Error("Refund not found");
    if (refund.paymentId) {
      await tx.$executeRaw`SELECT id FROM payments WHERE id = ${refund.paymentId} FOR UPDATE`;
    }
    const room =
      refund.status === RefundStatus.failed
        ? await roomLeft(refund, tx)
        : refund.amount;
    const covered = refund.amount.sub(room);
    const share = (of: Prisma.Decimal | null) =>
      of && room.gt(0)
        ? of.mul(room).div(refund.amount).toDecimalPlaces(2)
        : null;
    const wasStripes = refund.providerReference
      ? ` Stripe's failed refund: ${refund.providerReference}.`
      : "";
    const data: Prisma.RefundUpdateManyMutationInput = {
      status: RefundStatus.succeeded,
      nextAttemptAt: null,
      // Stripe can still tell us about the one that failed; it must not
      // reopen this.
      providerReference: null,
      ...(how.reason && { reason: how.reason }),
      ...(covered.gt(0)
        ? {
            amount: room,
            lastError: `Closed at ${room.toFixed(2)}: ${covered.toFixed(2)} of ${refund.amount.toFixed(2)} already went back in another refund.${wasStripes}`,
          }
        : wasStripes && { lastError: `Closed by an admin.${wasStripes}` }),
      // Nobody gives back a share of money the client didn't get, or that
      // another refund already took back (api#924).
      supplierClawback: how.given ? share(refund.supplierClawback) : null,
      commissionClawback: how.given ? share(refund.commissionClawback) : null,
    };
    const { count } = await tx.refund.updateMany({
      where: {
        id,
        OR: [
          { status: RefundStatus.failed },
          // One with nothing to send at Stripe is given by hand.
          ...(how.given
            ? [
                {
                  status: RefundStatus.pending,
                  providerIntent: null,
                  providerReference: null,
                },
              ]
            : []),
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
    if (!how.given) {
      // It went through once, was taken off payouts, and failed after that.
      await tx.payoutDeduction.deleteMany({
        where: { refundId: id, settledAt: null, reversalTriedAt: null },
      });
      const taken = await tx.payoutDeduction.count({ where: { refundId: id } });
      if (taken > 0) {
        console.error(
          `[PAYMENT-ATTENTION] Refund ${id} was rejected after it was taken off a payout: pay that share back by hand`,
        );
      }
    }
    return tx.refund.findUniqueOrThrow({ where: { id } });
  });
}
