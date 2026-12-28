import { Prisma, Refund, RefundStatus } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { conflict } from "../../utils/errors";
import { hasRoomToRetry } from "./refund-room";

/**
 * Closes a refund that won't be sent: the client got the money another way
 * (`given`), or an admin decided it isn't owed. One that is being sent settles
 * by itself, so closing it here as well could pay it twice (api#927).
 *
 * When the same money already went back in another refund, this one ends at
 * zero: counted at its amount too, it would hold back money still owed.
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
    const covered =
      refund.status === RefundStatus.failed &&
      !(await hasRoomToRetry(refund, tx));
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
      ...(covered
        ? {
            amount: 0,
            lastError: `Closed at zero: ${refund.amount.toFixed(2)} already went back in another refund.${wasStripes}`,
          }
        : wasStripes && { lastError: `Closed by an admin.${wasStripes}` }),
      // Nobody gives back a share of money the client didn't get, or that
      // another refund already took back (api#924).
      ...((covered || !how.given) && {
        supplierClawback: null,
        commissionClawback: null,
      }),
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
    return tx.refund.findUniqueOrThrow({ where: { id } });
  });
}
