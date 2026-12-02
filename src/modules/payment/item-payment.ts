import Stripe from "stripe";
import { Prisma } from "@prisma/client";
import { STRIPE_SECRET_KEY } from "../../config";
import { AppError } from "../../utils/errors";
import { currencyForCountry, toStripeAmount } from "../../utils/currency";

/**
 * Checks with Stripe that `transactionId` paid for this gear or service
 * booking in full, as BookingSvc.confirmPayment does for an event's: it
 * succeeded, was made for this booking, and covers its total in the currency
 * of the listing's country (api#559). A listing priced in another currency
 * than its country's can't be paid at all.
 */
export async function verifyItemPayment(
  booking: { id: string; totalAmount: Prisma.Decimal },
  transactionId: string,
  listing: { currency: string; country: string | null } | null | undefined,
): Promise<void> {
  if (!transactionId.startsWith("pi_")) {
    throw new AppError("Unsupported payment method", 400);
  }
  const expected = currencyForCountry(listing?.country);
  if (listing && listing.currency.toUpperCase() !== expected) {
    throw new AppError(
      `This listing is priced in another currency than ${expected}, so it can't be paid yet.`,
      409,
      "CURRENCY_MISMATCH",
    );
  }
  const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
    apiVersion: "2025-08-27.basil",
  });
  let intent: Stripe.PaymentIntent;
  try {
    intent = await stripe.paymentIntents.retrieve(transactionId);
  } catch {
    throw new AppError("Could not verify this payment with Stripe", 502);
  }
  if (intent.status !== "succeeded") {
    throw new AppError("This payment has not succeeded at Stripe", 409);
  }
  if (intent.metadata.bookingId !== booking.id) {
    throw new AppError("This payment was not made for this booking", 403);
  }
  if (
    intent.currency.toUpperCase() !== expected ||
    intent.amount < toStripeAmount(booking.totalAmount.toNumber(), expected)
  ) {
    throw new AppError("This payment does not cover the booking", 409);
  }
}
