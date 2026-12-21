import Stripe from "stripe";
import { BookingEditRequestStatus } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { STRIPE_SECRET_KEY } from "../../config";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

export type BookingKind = "asset" | "service" | "booking";

/** The column that names a change's booking. */
export const changeOf = (kind: BookingKind, id: string) =>
  kind === "asset"
    ? { assetBookingId: id }
    : kind === "service"
      ? { serviceBookingId: id }
      : { bookingId: id };

/** Asked for and unanswered, or approved and not paid yet. */
export const OPEN_CHANGE = {
  appliedAt: null,
  status: {
    in: [BookingEditRequestStatus.pending, BookingEditRequestStatus.approved],
  },
};

/**
 * Ends a cancelled booking's open change, so its price difference can't be paid
 * any more (api#851). Never throws: a payment that slips through is refunded
 * when it is settled (`BookingEditRequestSvc.settlePayment`).
 */
export async function voidOpenChanges(
  kind: BookingKind,
  bookingId: string,
): Promise<void> {
  try {
    const open = await prisma.bookingEditRequest.findMany({
      where: { ...changeOf(kind, bookingId), ...OPEN_CHANGE },
      select: { id: true, deltaPaymentIntentId: true },
    });
    for (const change of open) {
      if (change.deltaPaymentIntentId) {
        try {
          await stripe.paymentIntents.cancel(change.deltaPaymentIntentId);
        } catch (e) {
          console.error(`Couldn't cancel the payment of ${change.id}`, e);
          // It may just have been paid: the change stays open but is out of
          // time, so the sweep settles it and gives the payment back.
          await prisma.bookingEditRequest.updateMany({
            where: { id: change.id, ...OPEN_CHANGE },
            data: { expiresAt: new Date() },
          });
          continue;
        }
      }
      await prisma.bookingEditRequest.updateMany({
        where: { id: change.id, ...OPEN_CHANGE },
        data: { status: BookingEditRequestStatus.withdrawn },
      });
    }
  } catch (e) {
    console.error(`Couldn't end the open change of ${kind} ${bookingId}`, e);
  }
}
