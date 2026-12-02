import Stripe from "stripe";
import { Prisma } from "@prisma/client";
import { STRIPE_SECRET_KEY } from "../../config";
import { AppError } from "../../utils/errors";
import { toStripeCents } from "../../utils/pricing";

/**
 * Checks with Stripe that `transactionId` paid for this gear or service
 * booking in full, as BookingSvc.confirmPayment does for an event's: it
 * succeeded, was made for this booking, and covers its total.
 */
export async function verifyItemPayment(
  booking: { id: string; totalAmount: Prisma.Decimal },
  transactionId: string,
  /** The listing's own currency; mobile pays in it, web in pesos. */
  listingCurrency: string | undefined,
): Promise<void> {
  if (!transactionId.startsWith("pi_")) {
    throw new AppError("Unsupported payment method", 400);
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
  const currency = intent.currency.toLowerCase();
  if (
    !["php", listingCurrency?.toLowerCase()].includes(currency) ||
    intent.amount < toStripeCents(booking.totalAmount.toNumber())
  ) {
    throw new AppError("This payment does not cover the booking", 409);
  }
}
