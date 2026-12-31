import Stripe from "stripe";
import { STRIPE_SECRET_KEY } from "../../config";
import { AppError } from "../../utils/errors";
import { AppTransactionClient, prisma } from "../../utils/prisma";
import PayableRepo from "./payable.repository";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

/** A PaymentIntent nobody has paid yet, which would never expire by itself. */
const UNPAID_INTENT: ReadonlySet<Stripe.PaymentIntent.Status> = new Set([
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
]);

export const alreadyPaid = () =>
  new AppError("This booking is already paid.", 409, "NOT_PAYABLE");

const inProgress = () =>
  new AppError(
    "A payment for this booking is still being processed. Try again in a moment.",
    409,
    "PAYMENT_IN_PROGRESS",
  );

/** Stripe unreachable: refuse rather than start a payment blind. */
async function ask<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (err) {
    console.error("[PaymentAttemptSvc] Stripe call failed:", err);
    throw new AppError(
      "We couldn't check this booking's other payment. Try again in a moment.",
      503,
      "PAYMENT_CHECK_FAILED",
    );
  }
}

/**
 * One booking, one payment at a time (requirements: one outstanding balance,
 * rule 5; api#562). Before a new attempt to pay an event booking, every
 * attempt that may still be under way, from either way of paying, is checked
 * at Stripe first and never cancelled blind:
 *
 * - processing → the new attempt is refused;
 * - succeeded (not yet in the ledger) → refused as already paid;
 * - cancelled or expired → the new attempt may go ahead;
 * - opened but never paid → cancelled or expired, then it may go ahead. If
 *   Stripe refuses the cancel because it moved on, it is read again.
 *
 * Runs inside the caller's `PayableRepo.lockForPayment` transaction, so two
 * starts can't both pass.
 */
export default class PaymentAttemptSvc {
  /**
   * `keepIntent`: an unpaid intent the caller can hand back as it is (the
   * same amount, from the normal booking payment) instead of cancelling it.
   * Returns that intent, or null when a new attempt may start.
   */
  static async resolveOpenAttempts(
    bookingId: string,
    tx: AppTransactionClient,
    keepIntent?: (intent: Stripe.PaymentIntent) => boolean,
  ): Promise<Stripe.PaymentIntent | null> {
    const { intentId, sessionIds } = await PayableRepo.openAttempts(
      bookingId,
      tx,
    );
    for (const sessionId of sessionIds) {
      await this.resolveSession(sessionId, tx);
    }
    return intentId
      ? this.resolveIntent(bookingId, intentId, tx, keepIntent)
      : null;
  }

  /**
   * The same for an invoice that bills no booking (a sponsorship): its earlier
   * Checkout page is closed at Stripe before a new one opens, so it can't be
   * paid on both. Saved at once, not in the caller's transaction: the new
   * checkout is written in one of its own and would wait on it.
   */
  static async resolveInvoiceSessions(invoiceId: string): Promise<void> {
    for (const id of await PayableRepo.openSessions([invoiceId])) {
      await this.resolveSession(id, prisma);
    }
  }

  /**
   * The booking's last PaymentIntent. Its reference is cleared only once
   * Stripe itself says it is finished: cancelled, or succeeded and already in
   * the ledger. A cancel that fails or times out clears nothing: Stripe is
   * read again and its answer decides.
   */
  private static async resolveIntent(
    bookingId: string,
    intentId: string,
    tx: AppTransactionClient,
    keepIntent?: (intent: Stripe.PaymentIntent) => boolean,
  ): Promise<Stripe.PaymentIntent | null> {
    const finished = async () => {
      await PayableRepo.clearOpenPaymentIntent(bookingId, intentId, tx);
      return null;
    };
    let intent = await ask(() => stripe.paymentIntents.retrieve(intentId));
    for (let attempt = 0; attempt < 2; attempt++) {
      if (intent.status === "canceled") return finished();
      if (intent.status === "succeeded") {
        // Already in the ledger: a finished payment, not one under way. A
        // short one leaves the rest to pay with a new attempt.
        if (await PayableRepo.isPaidReference(intentId, tx)) return finished();
        throw alreadyPaid();
      }
      if (!UNPAID_INTENT.has(intent.status)) throw inProgress();
      if (keepIntent?.(intent)) return intent;
      try {
        intent = await stripe.paymentIntents.cancel(intentId);
      } catch {
        // Moved on (paid, or being paid) since it was read, or the request
        // failed: read it again.
        intent = await ask(() => stripe.paymentIntents.retrieve(intentId));
      }
    }
    throw inProgress();
  }

  private static async resolveSession(
    sessionId: string,
    tx: AppTransactionClient,
  ): Promise<void> {
    let session = await ask(() => stripe.checkout.sessions.retrieve(sessionId));
    for (let attempt = 0; attempt < 2; attempt++) {
      if (session.status === "expired") {
        await PayableRepo.closeCheckoutSession(sessionId, tx);
        return;
      }
      if (session.status === "complete") {
        throw session.payment_status === "unpaid"
          ? inProgress()
          : alreadyPaid();
      }
      try {
        await stripe.checkout.sessions.expire(sessionId);
        await PayableRepo.closeCheckoutSession(sessionId, tx);
        return;
      } catch {
        session = await ask(() => stripe.checkout.sessions.retrieve(sessionId));
      }
    }
    throw inProgress();
  }
}
