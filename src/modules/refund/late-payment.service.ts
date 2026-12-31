import Stripe from "stripe";
import {
  InvoiceSourceType,
  type Payment,
  PaymentStatus,
  Prisma,
  type Refund,
} from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import { STRIPE_SECRET_KEY } from "../../config";
import { AppError } from "../../utils/errors";
import { fromStripeAmount } from "../../utils/currency";
import { formatCurrency } from "../../utils/pricing";
import { bookingLink } from "../../utils/notification-links";
import { bookingCache } from "../../utils/cache-namespaces";
import {
  announceToAdmins,
  announceToUser,
} from "../../infrastructure/socket/invalidate";
import NotificationService from "../notifications/user-notification.service";
import PaymentRepo from "../payment/payment.repository";
import { GIVEN_BACK_KEY, queueRefund, sendRefund } from "./refund-outbox";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

type Kind = "event" | "asset" | "service";
type Intent = Pick<Stripe.PaymentIntent, "id" | "amount" | "currency">;

const keyOf = (intent: string) => `${GIVEN_BACK_KEY}${intent}`;
const REASON = "Paid after it was cancelled";

/** Why a whole payment goes back: what an admin reads, and the payer. */
const WHY = {
  cancelled: {
    reason: REASON,
    told: "arrived after the cancellation, so you are getting all of it back.",
  },
  duplicate: {
    reason: "Paid twice",
    told: "was a second payment for something you had already paid, so you are getting all of it back.",
  },
};
type Why = keyof typeof WHY;

/** Tells the payer's screen what happened to the payment it reports. */
export const paidTooLate = () =>
  new AppError(
    "This booking was cancelled before your payment went through. You are getting all of it back.",
    409,
    "PAID_AFTER_CANCELLATION",
  );

/** The same, for a booking another payment had already paid. */
const paidTwice = () =>
  new AppError(
    "This booking was already paid. You are getting this second payment back.",
    409,
    "PAID_TWICE",
  );

/**
 * A payment that lands once what it paid for is cancelled (api#964): the
 * cancellation didn't see it, so nothing else gives it back. All of it is
 * refunded, once, and nobody is paid from it.
 */
export default class LatePaymentSvc {
  /**
   * For a booking's own payment. False when the booking isn't cancelled;
   * "seen" when the cancellation counted this payment, so its own refund
   * stands. Can be repeated: it is given back once.
   */
  static async giveBack(
    kind: Kind,
    bookingId: string,
    intent: Intent,
  ): Promise<false | "seen" | "refunded"> {
    const amount = new Prisma.Decimal(
      fromStripeAmount(intent.amount, intent.currency),
    );
    const done = await prisma.$transaction(async (tx) => {
      const booking = await this.held(kind, bookingId, tx);
      if (booking?.status !== "cancelled") return null;
      const found = await tx.payment.findUnique({
        where: { providerReference: intent.id },
        include: { refunds: { select: { sendKey: true } } },
      });
      // A cancellation that saw it left a refund on it, also one of nothing.
      // A gear or service booking names the payment it was confirmed with.
      if (found?.refunds.length || booking.paidWith === intent.id) {
        const late = this.gaveBack(intent.id, found?.refunds);
        return late ? "refunded" : "seen";
      }

      const paid = {
        status: PaymentStatus.paid,
        amount,
        paidAt: found?.paidAt ?? new Date(),
      };
      const id = found?.id ?? (await this.record(kind, bookingId, intent, tx));
      await tx.payment.update({ where: { id }, data: paid });
      const refund = await queueRefund(tx, {
        target:
          kind === "event"
            ? { bookingId }
            : kind === "asset"
              ? { assetBookingId: bookingId }
              : { serviceBookingId: bookingId },
        paymentId: id,
        intent: intent.id,
        amount,
        currency: intent.currency.toUpperCase(),
        reason: REASON,
        sendKey: keyOf(intent.id),
      });
      return { userId: booking.userId, refund };
    });
    if (!done) return false;
    if (typeof done === "string") return done;
    await bookingCache.invalidateAll();
    await this.send(done.refund, done.userId, bookingId);
    return "refunded";
  }

  /** As `giveBack`, for a gear or service booking its payer reports as paid. */
  static async giveBackItem(
    kind: "asset" | "service",
    bookingId: string,
    transactionId: string,
  ): Promise<false | "seen" | "refunded"> {
    if (!transactionId.startsWith("pi_")) return false;
    const intent = await stripe.paymentIntents.retrieve(transactionId);
    if (
      intent.status !== "succeeded" ||
      intent.metadata.bookingId !== bookingId
    ) {
      return false;
    }
    return this.giveBack(kind, bookingId, intent);
  }

  /**
   * A gear or service booking paid again by another payment (two devices, or a
   * page left open): the second one goes back whole and the first stays. Throws
   * what its payer is told; does nothing when it isn't a second payment.
   */
  static async refuseSecondItemPayment(
    kind: "asset" | "service",
    bookingId: string,
    transactionId: string,
  ): Promise<void> {
    if (!transactionId.startsWith("pi_")) return;
    const intent = await stripe.paymentIntents.retrieve(transactionId);
    if (
      intent.status !== "succeeded" ||
      intent.metadata.bookingId !== bookingId
    ) {
      return;
    }
    const done = await prisma.$transaction(async (tx) => {
      const booking = await this.held(kind, bookingId, tx);
      if (
        !booking?.paidWith ||
        booking.paidWith === intent.id ||
        booking.status === "cancelled"
      ) {
        return null;
      }
      const found = await tx.payment.findUnique({
        where: { providerReference: intent.id },
        include: { refunds: { select: { sendKey: true } } },
      });
      if (this.gaveBack(intent.id, found?.refunds)) return "before";
      const id = found?.id ?? (await this.record(kind, bookingId, intent, tx));
      const payment = await tx.payment.update({
        where: { id },
        data: {
          status: PaymentStatus.paid,
          amount: fromStripeAmount(intent.amount, intent.currency),
          paidAt: found?.paidAt ?? new Date(),
        },
      });
      // Names no booking: a refund of one is taken off its owner's payout.
      const refund = await this.queue(
        payment,
        intent.currency,
        null,
        tx,
        "duplicate",
      );
      return { refund, userId: booking.userId };
    });
    if (!done) return;
    if (done !== "before") {
      await this.send(done.refund, done.userId, null, "duplicate");
    }
    throw paidTwice();
  }

  /**
   * Whether what an invoice bills is cancelled. The caller holds the invoice,
   * which a cancellation takes before it ends (api#953).
   */
  static async isClosed(
    invoiceId: string,
    tx: AppTransactionClient,
  ): Promise<{ bookingId: string | null } | null> {
    const invoice = await tx.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { status: true, items: true },
    });
    const id = { in: invoice.items.map((i) => i.sourceId) };
    const line = {
      where: { id },
      select: {
        booking: { select: { id: true, status: true } },
        event: { select: { eventStatus: true } },
      },
    };
    const billed: {
      booking: { id: string; status: string } | null;
      event?: { eventStatus: string };
    }[] = [
      ...(await tx.eventAssetTransaction.findMany(line)),
      ...(await tx.eventServiceTransaction.findMany(line)),
      ...(await tx.eventVenueTransaction.findMany(line)),
      ...(
        await tx.booking.findMany({
          where: { id },
          select: { id: true, status: true },
        })
      ).map((booking) => ({ booking })),
    ];
    if (billed.length > 0) {
      // Something of it is still on: that is what was paid for.
      const on = billed.some(
        (b) => (b.booking?.status ?? b.event?.eventStatus) !== "cancelled",
      );
      const ids = new Set(billed.map((b) => b.booking?.id));
      return on
        ? null
        : { bookingId: ids.size === 1 ? ([...ids][0] ?? null) : null };
    }
    // A sponsorship keeps no status of its own: its invoice was cancelled.
    const sponsorship = invoice.items.some(
      (i) => i.sourceType === InvoiceSourceType.sponsorship,
    );
    return sponsorship && invoice.status === "cancelled"
      ? { bookingId: null }
      : null;
  }

  /** Whether a payment has the refund `queue` records. */
  static gaveBack(
    intent: string,
    refunds: { sendKey: string | null }[] = [],
  ): boolean {
    return refunds.some((r) => r.sendKey?.startsWith(keyOf(intent)));
  }

  /** Records what goes back of a checkout's payment. `send` it after. */
  static queue(
    payment: Payment,
    currency: string,
    bookingId: string | null,
    tx: AppTransactionClient,
    why: Why = "cancelled",
  ): Promise<Refund> {
    return queueRefund(tx, {
      target: { bookingId },
      paymentId: payment.id,
      intent: payment.providerReference!,
      amount: payment.amount,
      currency: currency.toUpperCase(),
      reason: WHY[why].reason,
      sendKey: keyOf(payment.providerReference!),
    });
  }

  /** What fails here is sent again by the refund sweep. */
  static async send(
    refund: Refund,
    userId: string,
    bookingId: string | null,
    why: Why = "cancelled",
  ): Promise<void> {
    await sendRefund(refund.id).catch((e) =>
      console.error(`Refund ${refund.id} of a late payment not sent`, e),
    );
    announceToAdmins("disputes");
    announceToUser(userId, "bookings");
    NotificationService.create({
      userId,
      type: "PAYMENT_REFUNDED",
      title: "Your payment is being refunded",
      message: `${formatCurrency(refund.amount)} ${WHY[why].told}`,
      ...(bookingId && { metadata: { link: bookingLink(bookingId) } }),
    }).catch((e) =>
      console.error("Failed to tell a payer about a late payment", e),
    );
  }

  /** The booking, held so a cancellation is before this or after it. */
  private static async held(kind: Kind, id: string, tx: AppTransactionClient) {
    const where = { where: { id } };
    if (kind === "event") {
      await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${id} FOR UPDATE`;
      const b = await tx.booking.findUnique(where);
      return b && { status: b.status, userId: b.userId, paidWith: null };
    }
    if (kind === "asset") {
      await tx.$executeRaw`SELECT id FROM asset_bookings WHERE id = ${id} FOR UPDATE`;
    } else {
      await tx.$executeRaw`SELECT id FROM service_bookings WHERE id = ${id} FOR UPDATE`;
    }
    const b =
      kind === "asset"
        ? await tx.assetBooking.findUnique(where)
        : await tx.serviceBooking.findUnique(where);
    return (
      b && {
        status: b.status,
        userId: b.userId,
        paidWith: b.paymentTransactionId,
      }
    );
  }

  private static async record(
    kind: Kind,
    bookingId: string,
    intent: Intent,
    tx: AppTransactionClient,
  ): Promise<string> {
    const amount = fromStripeAmount(intent.amount, intent.currency);
    if (kind === "event") {
      // Open first: recorded as paid, it would settle the closed invoice.
      const { id } = await PaymentRepo.createPayment(
        {
          bookingId,
          amount,
          currency: intent.currency.toUpperCase(),
          method: "stripe",
          paymentType: "full",
          paymentStatus: PaymentStatus.pending,
          transactionId: intent.id,
        },
        tx,
      );
      return id;
    }
    const { id } = await tx.payment.create({
      data: {
        ...(kind === "asset"
          ? { assetBookingId: bookingId }
          : { serviceBookingId: bookingId }),
        amount,
        method: "stripe",
        status: PaymentStatus.pending,
        providerReference: intent.id,
      },
    });
    return id;
  }
}
