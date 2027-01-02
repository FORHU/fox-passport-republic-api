import { AppError, notFound } from "../../utils/errors";
import { stampAgreedPolicies } from "../cancellation-policy/agreed-policy";
import PaymentRepo, { PENDING_PAYMENT_TTL_MS } from "./payment.repository";
import { tellGuestsCancelled } from "../booking/booking-guest-notice";
import BookingRepo from "../booking/booking.repository";
import { sendBookingConfirmationEmail } from "../../utils/emails/confirmation";
import { bookingLink } from "../../utils/notification-links";
import { formatCurrency } from "../../utils/pricing";
import NotificationService from "../notifications/user-notification.service";
import EventRequestSvc from "../event-request/event-request.service";
import EventChatSvc from "../event-chat/event-chat.service";
import {
  recordAudit,
  recordChangeBy,
  type AuditActor,
} from "../audit/audit.service";
import AppointmentAccess from "../appointment/appointment.access";
import { can } from "../../types/permissions";
import crypto from "crypto";
import {
  BookingStatus,
  PaymentStatus,
  Prisma,
  TransactionStatus,
} from "@prisma/client";
import Stripe from "stripe";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { bookingCache } from "../../utils/cache-namespaces";

/**
 * Payments are cached in the **booking** namespace, not one of their own.
 *
 * A `Payment` is invoice-scoped now (`invoiceId`, not `bookingId`), reached
 * through the one-item Invoice `PaymentRepo` lazily creates per booking — but
 * they are read per booking, and changed by the same writes as the booking.
 * (The remaining balance is not cached; see `getRemainingBalance`.) Both
 * repositories already retire that namespace at every write,
 * so these reads arrive invalidated with no new invalidation point to
 * remember. A `payment` namespace would need every one of those writes to bump
 * two counters instead of one, and the second one is the one somebody forgets.
 *
 * The TTL is a floor on how wrong a read can be if a bump is ever missed, not
 * the mechanism keeping it right - §2b of `docs/REDIS-PLAN.md` is explicit that
 * payment status must not rely on expiry, because a citizen who has just paid
 * and is shown "unpaid" pays twice.
 */
const PAYMENT_TTL = 30;

/** Caller identity for the payment reads that check who is asking. */
export interface PaymentViewer {
  userId: string;
  systemRole?: string;
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002"
  );
}
import {
  currencyForCountry,
  fromStripeAmount,
  toStripeAmount,
} from "../../utils/currency";
import PayableRepo from "./payable.repository";
import AssetBookingSvc from "../asset-booking/asset-booking.service";
import ServiceBookingSvc from "../service-booking/service-booking.service";
import PaymentAttemptSvc from "./payment-attempt.service";
import OutsideRefundSvc from "../refund/outside-refund.service";
import RefundSvc from "../refund/refund.service";
import LatePaymentSvc from "../refund/late-payment.service";
import StripeConnectSvc from "../stripe-connect/stripe-connect.service";
import SavedCardsSvc from "./saved-cards.service";
import PayoutSvc from "../payout/payout.service";
import PaymentDisputeSvc from "./payment-dispute.service";
import {
  announceToAdmins,
  announceToUser,
} from "../../infrastructure/socket/invalidate";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

export default class PaymentSvc {
  /**
   * Cancel payments whose window has closed, and the pending bookings behind
   * them.
   *
   * A write that happens on the way into a read - every payment and booking
   * read calls it first - which is why it needs a cache bump nobody would think
   * to look for. It cancels *other people's* bookings, so the entries it
   * invalidates are not the ones the caller is about to fill.
   *
   * The repository method returns how many it cancelled, so the common case -
   * nothing expired - costs no invalidation at all, and the Events those
   * bookings belong to, whose status then follows them. Call this rather than
   * `PaymentRepo.cancelExpiredPayments` directly; that is the whole point of it
   * being here.
   */
  static async sweepExpiredPayments(): Promise<number> {
    const { cancelled, eventIds, bookings } =
      await PaymentRepo.cancelExpiredPayments();
    if (cancelled > 0) await bookingCache.invalidateAll();
    for (const eventId of eventIds) {
      await EventRequestSvc.syncStatusFromBookings(eventId);
    }
    for (const b of bookings) {
      const eventName = b.event?.name ?? "your event";
      // The citizen who booked it (api#863): only the bookings this sweep
      // closed, so a second sweep never tells them twice.
      await NotificationService.create({
        userId: b.userId,
        type: "BOOKING_AUTO_CANCELLED",
        title: "Booking cancelled",
        message: `Your booking for ${eventName} was cancelled because it wasn't paid in time.`,
        metadata: { link: bookingLink(b.id), bookingId: b.id },
      }).catch((e) =>
        console.error(`Failed to tell the booker of ${b.id} it lapsed`, e),
      );
      // Their guests' tickets no longer work (api#596).
      await tellGuestsCancelled(b.id, b.event?.name ?? "an event", b.startAt);
    }
    return cancelled;
  }

  // Generate unique transaction ID
  static generateTransactionId(): string {
    return `TXN-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
  }

  /**
   * Starts paying a booking of any kind (api#559). Only the citizen who made
   * it, only while it is open, and only for what is left: the total less what
   * is paid, in the currency of the country where it happens. An amount or
   * currency the app sends is checked against that, never used. A second tap
   * gets the same PaymentIntent back (Stripe idempotency key).
   */
  static async createPaymentIntent(
    data: {
      amount?: number;
      currency?: string;
      bookingId: string;
      description?: string;
      saveCard?: boolean;
    },
    viewer: { userId: string },
  ) {
    const payable = await PayableRepo.find(data.bookingId);
    // Someone else's booking answers like a missing one, so paying can't
    // confirm that an id exists (api#899).
    if (!payable || payable.userId !== viewer.userId) {
      throw notFound("Booking");
    }
    if (!payable.open) {
      throw new AppError("This booking can't be paid now.", 409, "NOT_PAYABLE");
    }
    if (payable.priceReview != null) {
      throw new AppError(
        "Review the updated package price before paying for this booking.",
        409,
        "PRICE_REVIEW_REQUIRED",
      );
    }

    // A venue booking that exceeded capacity sits in
    // pending_provider_confirmation until the mayor approves it — see
    // BookingSvc.createBooking's venue branch. Nothing about it is payable
    // yet: charging first and asking the mayor to confirm afterward would
    // let a citizen pay for a headcount the venue might not actually fit.
    const pendingVenueRequest = await prisma.eventVenueTransaction.findFirst({
      where: {
        bookingId: data.bookingId,
        status: "pending_provider_confirmation",
      },
      select: { id: true },
    });
    if (pendingVenueRequest) {
      throw new AppError(
        "This booking is still awaiting the Venue Foxer's approval before you can pay.",
        400,
      );
    }
    // The same for gear or a service still waiting for its Supplier: an item
    // added to the booking, a replacement (ADR 0010), or an unmatched Supplier
    // asked first. Checkout refuses them too (BlockingItemsError).
    const where = {
      bookingId: data.bookingId,
      status: "pending_provider_confirmation" as const,
      included: true,
    };
    const [pendingAsset, pendingService] = await Promise.all([
      prisma.eventAssetTransaction.findFirst({ where, select: { id: true } }),
      prisma.eventServiceTransaction.findFirst({ where, select: { id: true } }),
    ]);
    if (pendingAsset || pendingService) {
      throw new AppError(
        "Some Suppliers haven't confirmed yet. You can pay once they do.",
        409,
        "AWAITING_SUPPLIERS",
      );
    }

    // A public event is paid only once everyone agreed, within the time to
    // pay (api#578).
    const listing = await prisma.bookingPublicListing.findUnique({
      where: { bookingId: data.bookingId },
      select: { agreedAt: true, payBy: true },
    });
    if (listing && !listing.agreedAt) {
      throw new AppError(
        "The venue owner hasn't agreed to a public event yet. You can pay once they do.",
        409,
        "AWAITING_AGREEMENT",
      );
    }
    if (listing?.payBy && listing.payBy <= new Date()) {
      throw new AppError(
        "The time to pay for this public event is over.",
        409,
        "PAY_DEADLINE_PASSED",
      );
    }

    const currency = currencyForCountry(payable.country);
    if (payable.listingCurrencies.some((c) => c.toUpperCase() !== currency)) {
      throw new AppError(
        `Something on this booking is priced in another currency than ${currency}, so it can't be paid yet.`,
        409,
        "CURRENCY_MISMATCH",
      );
    }
    // Gear and service bookings have one way of paying: nothing to share.
    if (payable.kind !== "event") {
      const due = this.dueOrRefuse(
        payable.total - payable.paid,
        currency,
        data,
      );
      const customer = await SavedCardsSvc.customerFor(viewer.userId);
      const intent = await this.makeIntent(data, due, currency, customer);
      return this.intentResult(intent, due, currency);
    }

    // An event booking can also be paid by the event checkout (api#562): one
    // lock for every start of a payment on this booking, the balance read
    // from the shared ledger under it, and any other attempt still under way
    // resolved at Stripe before this one starts.
    const result = await prisma.$transaction(
      async (tx) => {
        await PayableRepo.lockForPayment(data.bookingId, tx);
        const review = await tx.booking.findUnique({
          where: { id: data.bookingId },
          select: { supplierWithdrawalPriceReview: true, totalAmount: true },
        });
        if (review?.supplierWithdrawalPriceReview != null) {
          throw new AppError(
            "Review the updated package price before paying for this booking.",
            409,
            "PRICE_REVIEW_REQUIRED",
          );
        }
        // An item was added or removed since it was read, without the lock.
        if (review && review.totalAmount.toNumber() !== payable.total) {
          throw new AppError(
            "This booking's price just changed. Check the new total and try again.",
            409,
            "AMOUNT_MISMATCH",
          );
        }
        // api#710: the policy shown now is what the customer pays under.
        await stampAgreedPolicies(data.bookingId, tx);
        const paid = await PayableRepo.paidForBooking(
          data.bookingId,
          undefined,
          tx,
        );
        const due = this.dueOrRefuse(payable.total - paid, currency, data);
        const kept = await PaymentAttemptSvc.resolveOpenAttempts(
          data.bookingId,
          tx,
          (intent) =>
            intent.amount === due &&
            intent.currency === currency.toLowerCase() &&
            intent.metadata?.bookingId === data.bookingId,
        );
        // The payer's Stripe customer, so the card can be saved, or a saved
        // one used (api#879).
        const customer = await SavedCardsSvc.customerFor(viewer.userId);
        if (data.saveCard && !customer) {
          throw new AppError(
            "Card saving isn't available right now. Please try again without saving the card.",
            503,
            "CARD_SAVING_UNAVAILABLE",
          );
        }
        const intent = kept
          ? await SavedCardsSvc.withCustomer(kept, customer, data.saveCard)
          : await this.makeIntent(data, due, currency, customer, data.saveCard);
        if (!kept) {
          await PayableRepo.setOpenPaymentIntent(data.bookingId, intent.id, tx);
        }
        return this.intentResult(intent, due, currency);
      },
      // Waits behind another start on this booking, and asks Stripe.
      { timeout: 20000 },
    );
    // `stampAgreedPolicies` changes the booking through the transaction client,
    // outside BookingRepo's cache-aware write methods. Retire cached reads only
    // after the transaction commits so an immediate checkout refetch sees it.
    await bookingCache.invalidateAll();
    return result;
  }

  /**
   * What the app gets back: the intent, and what it charges, so checkout
   * shows the amount the card is charged rather than its own sum.
   */
  private static intentResult(
    intent: Stripe.PaymentIntent,
    due: number,
    currency: string,
  ) {
    return {
      clientSecret: intent.client_secret,
      paymentIntentId: intent.id,
      amount: fromStripeAmount(due, currency),
      currency,
    };
  }

  /**
   * What is left to pay, in the currency's smallest unit; refused when
   * nothing is, or when the app sent another amount or currency.
   */
  private static dueOrRefuse(
    remaining: number,
    currency: string,
    sent: { amount?: number; currency?: string },
  ): number {
    const due = toStripeAmount(remaining, currency);
    if (due <= 0) {
      throw new AppError("This booking is already paid.", 409, "NOT_PAYABLE");
    }
    const sentCurrency = sent.currency?.toUpperCase();
    if (
      (sent.amount !== undefined &&
        toStripeAmount(sent.amount, currency) !== due) ||
      (sentCurrency !== undefined && sentCurrency !== currency)
    ) {
      throw new AppError(
        `The amount to pay is ${fromStripeAmount(due, currency)} ${currency}.`,
        409,
        "AMOUNT_MISMATCH",
      );
    }
    return due;
  }

  /**
   * A PaymentIntent for [due]. A second tap gets the same intent back
   * (Stripe idempotency key). An intent that key returns already cancelled
   * (the event checkout cancelled it, api#562) can't be paid, so a new one
   * is made under a key that names it.
   *
   * Stripe answers a repeated key by replaying its first response, so the
   * status in it is the one the intent had when it was made, not now: a
   * replay is read again before its status is trusted. Found in the app
   * test of api#587: Pay after Pay Now handed back the cancelled intent.
   *
   * With the payer's Stripe [customer], the app can save the card or pay
   * with a saved one (api#879); without one it pays as before.
   */
  private static async makeIntent(
    data: { bookingId: string; description?: string },
    due: number,
    currency: string,
    customer: string | null = null,
    saveCard = false,
  ): Promise<Stripe.PaymentIntent> {
    const params = {
      amount: due,
      currency: currency.toLowerCase(),
      metadata: {
        bookingId: data.bookingId,
      },
      description: data.description,
      automatic_payment_methods: {
        enabled: true,
      },
      ...(customer ? { customer } : {}),
      ...(saveCard ? { setup_future_usage: "on_session" as const } : {}),
    };
    // The same booking, amount and wording: the intent already made.
    let idempotencyKey = `booking-pay:${crypto
      .createHash("sha256")
      .update(JSON.stringify(params))
      .digest("hex")
      .slice(0, 32)}`;
    const create = async (key: string) => {
      const made = await stripe.paymentIntents.create(params, {
        idempotencyKey: key,
      });
      const replayed =
        made.lastResponse?.headers?.["idempotent-replayed"] === "true";
      return replayed ? stripe.paymentIntents.retrieve(made.id) : made;
    };
    let intent = await create(idempotencyKey);
    for (let i = 0; i < 3 && intent.status === "canceled"; i++) {
      idempotencyKey = `${idempotencyKey}:after:${intent.id}`;
      intent = await create(idempotencyKey);
    }
    return intent;
  }

  /**
   * Why a succeeded PaymentIntent doesn't pay what was left on an event
   * booking, or null when it does (api#559): another currency than the
   * booking's country, or less than the total less what was paid before it.
   * Gear and services are checked by `verifyItemPayment`; anything else is
   * not this check's to judge.
   */
  static async intentShortfall(
    bookingId: string,
    intent: { id: string; amount: number; currency: string },
  ): Promise<string | null> {
    const payable = await PayableRepo.find(bookingId);
    if (payable?.kind !== "event") return null;
    const currency = currencyForCountry(payable.country);
    const paidIn = intent.currency.toUpperCase();
    if (paidIn !== currency) {
      return `paid in ${paidIn}, the booking is charged in ${currency}`;
    }
    const before = await PayableRepo.paidForBooking(bookingId, intent.id);
    const due = toStripeAmount(payable.total - before, currency);
    if (intent.amount < due) {
      return `paid ${fromStripeAmount(intent.amount, currency)} of ${fromStripeAmount(due, currency)} ${currency}`;
    }
    return null;
  }

  /**
   * Keeps the money of a payment that doesn't cover its booking without
   * confirming anything, so a person can refund it or settle the rest.
   */
  static async recordShortPayment(
    bookingId: string,
    intent: { id: string; amount: number; currency: string },
  ): Promise<void> {
    if (await PaymentRepo.getPaymentByTransactionId(intent.id)) return;
    await this.createPayment({
      bookingId,
      amount: fromStripeAmount(intent.amount, intent.currency),
      currency: intent.currency.toUpperCase(),
      method: "stripe",
      paymentType: "deposit",
      paymentStatus: PaymentStatus.paid,
      transactionId: intent.id,
    });
  }

  // GET ALL PAYMENTS
  static async getAllPayments(filters?: {
    bookingId?: string;
    paymentStatus?: PaymentStatus;
  }) {
    // Outside the cached block on purpose: the sweep is a write, and skipping
    // it on a cache hit would leave expired payments pending for as long as the
    // entry lived.
    await this.sweepExpiredPayments();

    const key = `payments:all:${filters?.bookingId ?? "*"}:${
      filters?.paymentStatus ?? "*"
    }`;
    return bookingCache.cached(key, PAYMENT_TTL, () =>
      PaymentRepo.getAllPayments(filters),
    );
  }

  // GET PAYMENT BY ID
  static async getPaymentById(id: string) {
    await this.sweepExpiredPayments();

    const payment = await bookingCache.cached(
      `payments:id:${id}`,
      PAYMENT_TTL,
      () => PaymentRepo.getPaymentById(id),
    );
    if (!payment) {
      throw notFound("Payment");
    }
    return payment;
  }

  // GET PAYMENT BY TRANSACTION ID
  static async getPaymentByTransactionId(transactionId: string) {
    await this.sweepExpiredPayments();

    const payment = await bookingCache.cached(
      `payments:txn:${transactionId}`,
      PAYMENT_TTL,
      () => PaymentRepo.getPaymentByTransactionId(transactionId),
    );
    if (!payment) {
      throw notFound("Payment");
    }
    return payment;
  }

  /**
   * Who may see what was paid for a booking: the person who booked it, an
   * admin with `payments:read:all`, and whoever may see the Event's sales -
   * its Owner, or staff whose Appointment grants `event:view-sales`.
   *
   * Narrower than `BookingSvc.getBookingForViewer` on purpose. An invited
   * attendee can see the booking they're on but not what the booker paid, and
   * check-in helpers and venue staff need the guest list, not the money.
   *
   * These routes used to need only a sign-in, so any user holding a booking id
   * could read its payments and balance. Everyone else now gets the same "not
   * found" a missing booking gives, so an id reveals nothing about whether the
   * booking exists.
   */
  static async assertCanViewBookingPayments(
    bookingId: string,
    viewer: PaymentViewer,
  ): Promise<void> {
    if (can(viewer.systemRole, "payments:read:all")) return;

    const booking = await BookingRepo.findPaymentContext(bookingId);
    if (!booking) throw notFound("Booking");
    if (booking.userId === viewer.userId) return;
    if (
      await AppointmentAccess.canOnEvent(
        booking.eventId,
        viewer.userId,
        "event:view-sales",
      )
    ) {
      return;
    }

    throw notFound("Booking");
  }

  /**
   * `getPaymentByTransactionId`, for a caller who has to be allowed to see it:
   * the payer, an admin, or anyone `assertCanViewBookingPayments` lets see a
   * booking the payment's invoice covers. Everyone else gets "not found".
   */
  static async getPaymentByTransactionIdForViewer(
    transactionId: string,
    viewer: PaymentViewer,
  ) {
    const payment = await this.getPaymentByTransactionId(transactionId);
    if (can(viewer.systemRole, "payments:read:all")) return payment;
    if (payment.invoice?.payer?.id === viewer.userId) return payment;

    for (const item of payment.invoice?.items ?? []) {
      if (!item.sourceId) continue;
      try {
        await this.assertCanViewBookingPayments(item.sourceId, viewer);
        return payment;
      } catch (err) {
        // A refusal means "not this booking, try the next one". Anything else
        // (the database being down, say) is a real failure.
        if (!(err instanceof AppError && err.status === 404)) throw err;
      }
    }

    throw notFound("Payment");
  }

  /** Only Stripe says what was paid or given back; the attempt is audited (api#939). */
  static async refuseManualRecord(
    action: "payment.create_manual" | "payment.update_manual",
    targetId: string,
    actor: AuditActor,
    metadata: Record<string, unknown>,
  ): Promise<never> {
    await recordAudit({
      actorId: actor.userId,
      actorEmail: actor.email,
      action,
      targetId,
      outcome: "refused",
      metadata: { ...metadata, refusedBecause: "MANUAL_PAYMENT_RETIRED" },
    });
    throw new AppError(
      "Payments can't be recorded or changed by hand any more. Stripe records what is paid and refunded.",
      410,
      "MANUAL_PAYMENT_RETIRED",
    );
  }

  // CREATE PAYMENT
  static async createPayment(
    data: {
      bookingId: string;
      amount: number;
      currency: string;
      method: string;
      paymentType: "deposit" | "full";
      paymentStatus?: PaymentStatus;
      expiresAt?: Date;
      transactionId?: string;
      paidAt?: Date;
    },
    tx?: AppTransactionClient,
  ) {
    let transactionId = data.transactionId || this.generateTransactionId();
    while (
      !data.transactionId &&
      (await PaymentRepo.transactionIdExists(transactionId, tx))
    ) {
      transactionId = this.generateTransactionId();
    }

    const paymentStatus = data.paymentStatus || PaymentStatus.pending;
    const payment = await PaymentRepo.createPayment(
      {
        bookingId: data.bookingId,
        amount: data.amount,
        currency: data.currency || "PHP",
        method: data.method,
        paymentType: data.paymentType,
        paymentStatus,
        transactionId,
        expiresAt: data.expiresAt,
        paidAt:
          data.paidAt ||
          (paymentStatus === PaymentStatus.paid ? new Date() : undefined),
      },
      tx,
    );

    // If this payment is a Stripe payment (either method explicitly 'stripe'
    // or the transactionId looks like a Stripe PaymentIntent ID), store the
    // Stripe id on the Booking.stripePaymentId field so the booking is linked
    // to the Stripe payment externally. This keeps booking.stripePaymentId
    // populated for downstream reporting and idempotency checks.
    try {
      const looksLikeStripeId =
        String(transactionId).startsWith("pi_") || data.method === "stripe";
      if (looksLikeStripeId) {
        await BookingRepo.setStripePaymentId(data.bookingId, transactionId, tx);
      }
    } catch (err) {
      // Non-fatal: log and continue. Do not fail the payment creation because
      // booking stripePaymentId couldn't be written (unique constraint, etc).
      console.error("Failed to write stripePaymentId to booking:", err);
    }

    if (paymentStatus === PaymentStatus.paid && tx) {
      throw new Error(
        "Paid payments must be recorded after the booking transaction commits",
      );
    }
    if (paymentStatus === PaymentStatus.paid) {
      await this.recordPaidForPackage(data.bookingId, data.amount);
    }

    return payment;
  }

  /**
   * A payment that cleared, on its booking's package History
   * (EventTemplateSvc.history). The guest who paid is the actor: Stripe's
   * webhook brings no user, but the payment is theirs. A booking with no
   * package has no History to join. Never throws.
   */
  private static async recordPaidForPackage(bookingId: string, amount: number) {
    try {
      const booking = await prisma.booking.findUnique({
        where: { id: bookingId },
        select: { userId: true, event: { select: { templateId: true } } },
      });
      const templateId = booking?.event?.templateId;
      if (!booking || !templateId) return;
      await recordChangeBy(booking.userId, "booking.paid", templateId, {
        bookingId,
        amount,
      });
    } catch (e) {
      console.error("AUDIT WRITE FAILED", "booking.paid", bookingId, e);
    }
  }

  // UPDATE PAYMENT
  static async updatePayment(
    id: string,
    data: Partial<{
      paymentStatus: PaymentStatus;
    }>,
  ) {
    // Check if payment exists and is not expired/cancelled
    const payment = await PaymentRepo.getPaymentById(id);
    if (!payment) {
      throw notFound("Payment");
    }

    if (payment.status === PaymentStatus.cancelled) {
      throw new AppError("Cannot update a cancelled payment", 409);
    }

    if (
      payment.status === PaymentStatus.pending &&
      Date.now() - payment.createdAt.getTime() > PENDING_PAYMENT_TTL_MS
    ) {
      await this.sweepExpiredPayments();
      // A booking that waited for an answer has longer to pay: the sweep
      // leaves its payment as it is.
      const swept = await PaymentRepo.getPaymentById(id);
      if (swept?.status !== PaymentStatus.pending) {
        throw new AppError("Payment has expired and is now cancelled", 409);
      }
    }

    const updated = await PaymentRepo.updatePayment(id, {
      paymentStatus: data.paymentStatus,
      paidAt:
        data.paymentStatus === PaymentStatus.paid
          ? (payment.paidAt ?? new Date())
          : undefined,
    });

    // `paymentType` (deposit/full) is no longer stored on `Payment` — every
    // real payment was one or the other, so the old check was always true for
    // any payment reaching `paid`; this keeps that behavior without the field.
    const bookingId = updated.invoice?.items[0]?.sourceId;
    if (data.paymentStatus === PaymentStatus.paid && bookingId) {
      await this.settleBooking(bookingId);

      // Only when this call is what made it paid: both the webhook and the
      // client's confirmation reach here for the same payment.
      if (payment.status !== PaymentStatus.paid) {
        await this.recordPaidForPackage(bookingId, Number(updated.amount));
      }
    }

    return updated;
  }

  /**
   * Records a succeeded PaymentIntent as its booking's payment, once, for both
   * the page's confirmation and the webhook. Returns the payment's id. One
   * already paid or refunded stays as it is.
   */
  static async recordIntentPayment(
    bookingId: string,
    intent: { id: string; amount: number; currency: string },
  ): Promise<string> {
    let target = await PaymentRepo.claimForIntent(bookingId, intent.id);
    if (!target) {
      try {
        const created = await this.createPayment({
          bookingId,
          amount: fromStripeAmount(intent.amount, intent.currency),
          currency: intent.currency.toUpperCase(),
          method: "stripe",
          paymentType: "full",
          paymentStatus: PaymentStatus.paid,
          transactionId: intent.id,
        });
        return created.id;
      } catch (err) {
        // The other report of this charge created it first.
        if (!isUniqueViolation(err)) throw err;
        target = await PaymentRepo.claimForIntent(bookingId, intent.id);
        if (!target) throw err;
      }
    }
    // Swept as expired (`cancelExpiredPayments`) before this success arrived,
    // while the booking is still on: a person decides.
    if (target.status === PaymentStatus.cancelled) {
      throw new AppError(
        "Payment was cancelled before Stripe confirmed it",
        409,
      );
    }
    if (
      target.status === PaymentStatus.pending ||
      target.status === PaymentStatus.failed
    ) {
      await this.updatePayment(target.id, {
        paymentStatus: PaymentStatus.paid,
      });
    }
    return target.id;
  }

  /**
   * A direct venue booking's voucher counts as used once it is paid, whether
   * the page or only the webhook reported it. `Event.voucherId` is set for no
   * other booking. Never throws: the payment is already recorded.
   */
  private static async redeemVenueVoucher(eventId: string, userId: string) {
    try {
      const event = await prisma.event.findUnique({
        where: { id: eventId },
        select: { voucherId: true, discountAmount: true },
      });
      if (!event?.voucherId || event.discountAmount.toNumber() <= 0) return;
      await prisma.voucherRedemption.createMany({
        data: [
          {
            voucherId: event.voucherId,
            userId,
            eventId,
            discountAmount: event.discountAmount,
          },
        ],
        skipDuplicates: true,
      });
    } catch (e) {
      console.error(`Failed to record voucher redemption for ${eventId}`, e);
    }
  }

  /**
   * A booking's PaymentIntent was paid: it is no longer an attempt under way
   * that another way of paying has to ask Stripe about (api#562). Clears only
   * that intent, so a newer one stays.
   */
  static async paymentIntentPaid(
    bookingId: string,
    intentId: string,
  ): Promise<void> {
    await PayableRepo.clearOpenPaymentIntent(bookingId, intentId);
  }

  /**
   * The one settlement step every way of paying an event booking runs after
   * a payment is recorded as paid (api#562, api#563): the PaymentIntent
   * webhook, the client's confirmation, a settled pending payment, and the
   * event checkout's webhook. Safe to run any number of times.
   *
   * - Only a booking still `pending` or `confirmed`: a cancelled, completed
   *   or refunded one is never changed.
   * - Only once its payments, from every way of paying, cover its total
   *   (`PayableRepo.paidForBooking`); a short payment changes nothing (api#559).
   * - `pending` → `confirmed`, by one caller only (`markConfirmed`); that
   *   caller awards the First Booking badge and tells the booker, the
   *   organizer and admins.
   * - Its included `pending` lines are approved, so its Foxers are paid once
   *   the booking completes. Also for an already-confirmed booking, which
   *   repairs one a legacy match payment left with pending lines (api#563).
   *
   * Paid in full is not "the event happened": check-in and completion (which
   * pays the Foxers) come later, never on payment
   * (docs/adr/0002-stripe-connect-payouts.md). Returns whether this call
   * confirmed the booking.
   */
  static async settleBooking(bookingId: string): Promise<boolean> {
    const booking = await BookingRepo.findPaymentContext(bookingId);
    if (
      !booking ||
      (booking.status !== BookingStatus.pending &&
        booking.status !== BookingStatus.confirmed)
    ) {
      return false;
    }
    const payable = await PayableRepo.find(bookingId);
    if (payable?.kind !== "event") return false;
    const currency = currencyForCountry(payable.country);
    if (toStripeAmount(payable.total - payable.paid, currency) > 0) {
      return false;
    }

    let confirmed = false;
    if (booking.status === BookingStatus.pending) {
      // The repository retires the cache before this returns, which is what
      // makes the announcement below safe: the client refetches the booking
      // the moment the socket message lands, and a booking still reading
      // "unpaid" is how someone pays twice.
      confirmed = await BookingRepo.markConfirmed(bookingId);
      if (confirmed) {
        // Only the pending -> confirmed winner sends, whether it was the
        // client, a PaymentIntent, or hosted Checkout (api#707).
        await this.notifyBookingConfirmed(
          bookingId,
          booking.userId,
          booking.event?.organizerId,
          payable.paid,
        );
        await this.awardFirstBookingBadge(bookingId);
        await this.sendGuestInvitations(bookingId);
        // The event's group chat, with the host, from the moment it is booked
        // (api#877). Never throws: the minute sweep makes it otherwise.
        await EventChatSvc.sync(bookingId);
        announceToUser(booking.userId, "bookings");
        announceToUser(booking.event?.organizerId, "bookings");
        announceToAdmins("bookings");
      }
    }
    await this.approveBookingTransactions(bookingId);
    // Again on a repeat, so one that failed the first time is still counted.
    if (payable.total > 0) {
      await this.redeemVenueVoucher(booking.eventId, booking.userId);
    }
    if (toStripeAmount(payable.total - payable.paid, currency) <= 0) {
      await prisma.booking.updateMany({
        where: {
          id: bookingId,
          supplierWithdrawalPriceReview: { not: Prisma.DbNull },
        },
        data: { supplierWithdrawalPriceReview: Prisma.DbNull },
      });
    }
    return confirmed;
  }

  private static async notifyBookingConfirmed(
    bookingId: string,
    guestId: string,
    hostId: string | undefined,
    totalPaid: number,
  ) {
    try {
      const details = await BookingRepo.findConfirmationDetails(bookingId);
      if (!details) return;
      const eventName = details.event?.name ?? "Your Booking";
      const venues = details.venueTransactions;
      const venueName =
        venues.find((line) => line.included)?.venue?.name ??
        venues[0]?.venue?.name ??
        details.event?.name ??
        "Venue";
      if (details.user?.email) {
        void sendBookingConfirmationEmail({
          to: details.user.email,
          eventName,
          bookingId,
          startDate: details.startAt?.toISOString() ?? "N/A",
          totalPaid: formatCurrency(totalPaid),
          venueName,
        }).catch((e) => console.error("Booking confirmation email failed", e));
      }
      const notify = (userId: string, title: string, message: string) =>
        NotificationService.create({
          userId,
          type: "BOOKING_CONFIRMED",
          title,
          message,
          metadata: { link: bookingLink(bookingId) },
        }).catch((e) => console.error("Booking notification failed", e));
      void notify(
        guestId,
        "Booking confirmed",
        `Your booking for ${eventName} is confirmed.`,
      );
      if (hostId && hostId !== guestId) {
        void notify(
          hostId,
          "New booking",
          `You have a new confirmed booking for ${eventName}.`,
        );
      }
    } catch (error) {
      console.error("Failed to prepare booking confirmation", error);
    }
  }

  /**
   * The "First Booking" badge for a booking whose payment was just confirmed.
   * Loaded on demand and fenced off completely: a badge must never fail, slow
   * or undo a payment, so nothing it does can reach the caller.
   */
  private static async awardFirstBookingBadge(
    bookingId: string,
  ): Promise<void> {
    try {
      const { default: PassportSvc } =
        await import("../passport/passport.service");
      await PassportSvc.awardFirstBookingBadge(bookingId);
    } catch (e) {
      console.warn("[PaymentSvc] First Booking badge failed:", e);
    }
  }

  /**
   * Invitations held back because the guest list was closed before the
   * booking was paid go out once it is confirmed (api#569). Fenced off like
   * the badge: an invitation must never fail or undo a payment.
   */
  private static async sendGuestInvitations(bookingId: string): Promise<void> {
    try {
      const { default: InvitationSvc } =
        await import("../invitation/invitation.service");
      await InvitationSvc.sendForBooking(bookingId);
    } catch (e) {
      console.warn("[PaymentSvc] Guest invitations failed:", e);
    }
  }

  /**
   * What is still owed on a booking of any kind, from the same numbers
   * `createPaymentIntent` charges: the booking's total less what is paid, in
   * the currency of the country where it happens. `payable` says whether a
   * payment can start for it now.
   *
   * The booking's citizen, an admin, or (for an event booking) whoever
   * `assertCanViewBookingPayments` lets see it; everyone else gets "not found".
   *
   * Not cached: gear, service and event-checkout payments don't retire the
   * booking namespace, and a citizen shown a stale balance pays the wrong
   * amount or is told to pay what they already paid.
   */
  static async getRemainingBalance(bookingId: string, viewer: PaymentViewer) {
    const payable = await PayableRepo.find(bookingId);
    if (!payable) throw notFound("Booking");
    if (payable.userId !== viewer.userId) {
      if (payable.kind === "event") {
        await this.assertCanViewBookingPayments(bookingId, viewer);
      } else if (!can(viewer.systemRole, "payments:read:all")) {
        throw notFound("Booking");
      }
    }

    const currency = currencyForCountry(payable.country);
    // Rounded to the currency's smallest unit, as the charge is.
    const due = Math.max(
      0,
      toStripeAmount(payable.total - payable.paid, currency),
    );
    const remainingBalance = fromStripeAmount(due, currency);
    return {
      totalAmount: payable.total,
      paidAmount: payable.paid,
      remainingBalance,
      currency,
      payable: payable.open && due > 0 && payable.priceReview == null,
    };
  }

  /**
   * One booking's payments. On the confirmation path, which is why it is the
   * read this section was most careful about: it decides whether a pending
   * payment is completed or a fresh one created, so a stale answer here writes
   * a second payment row rather than merely showing a wrong number.
   *
   * It is safe because it is retired at the write, not at the TTL - and because
   * `confirmPayment` reads it *before* it writes anything, so its own writes
   * cannot race it.
   */
  static async getBookingPayments(bookingId: string) {
    return bookingCache.cached(
      `payments:booking:${bookingId}`,
      PAYMENT_TTL,
      () => PaymentRepo.getBookingPayments(bookingId),
    );
  }

  /**
   * Bulk-approve all included pending item transactions for a booking.
   * Called when payment is completed → booking confirmed, so that providers
   * are eligible for payouts when the booking later moves to "completed".
   */
  private static async approveBookingTransactions(bookingId: string) {
    try {
      await prisma.$transaction([
        // The booking before its lines, as every cancellation (api#930).
        prisma.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`,
        prisma.eventAssetTransaction.updateMany({
          where: {
            bookingId,
            included: true,
            status: TransactionStatus.pending,
          },
          data: { status: TransactionStatus.approved },
        }),
        prisma.eventServiceTransaction.updateMany({
          where: {
            bookingId,
            included: true,
            status: TransactionStatus.pending,
          },
          data: { status: TransactionStatus.approved },
        }),
        prisma.eventVenueTransaction.updateMany({
          where: {
            bookingId,
            included: true,
            status: TransactionStatus.pending,
          },
          data: { status: TransactionStatus.approved },
        }),
      ]);
    } catch (err) {
      // Non-fatal: log but don't fail the payment update. Providers can still
      // be approved manually via the reviewItem endpoint.
      console.error(
        `Failed to auto-approve transactions for booking ${bookingId}:`,
        err,
      );
    }
  }

  /**
   * Everything the Stripe webhook does once the signature has been verified.
   *
   * The controller keeps the signature check - that needs the raw body and the
   * request headers, which are HTTP concerns - and hands the decoded event
   * here. Everything below used to sit in the controller with its own `prisma`
   * calls; see `docs/REDIS-PLAN.md` §0b.
   *
   * Every event handled here runs inside the controller's
   * `WebhookSvc.processEventWithIdempotency` (api#362): a redelivery is
   * skipped, and a throw leaves the event unprocessed and the 5xx makes
   * Stripe retry it. So a handler throws only for what a retry could fix.
   */
  static async handleStripeEvent(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case "payment_intent.succeeded":
        await this.settleSucceededIntent(
          event.data.object as Stripe.PaymentIntent,
        );
        break;

      case "payment_intent.payment_failed":
        await this.markIntentFailed(event.data.object as Stripe.PaymentIntent);
        break;

      case "charge.refunded":
        await this.markChargeRefunded(event.data.object as Stripe.Charge);
        break;

      case "transfer.reversed":
        await PayoutSvc.recordOutsideReversals(
          (event.data.object as Stripe.Transfer).id,
        );
        break;

      case "refund.updated": {
        const refundUpdated = event.data.object as Stripe.Refund;
        if (refundUpdated.status === "failed") {
          await RefundSvc.handleWebhookRefundFailed(event);
        } else if (refundUpdated.status === "succeeded") {
          await RefundSvc.handleWebhookRefundSucceeded(event);
        }
        break;
      }

      case "account.updated": {
        // Keeps User.stripeChargesEnabled/stripePayoutsEnabled/stripeOnboardingComplete
        // in sync with the connected account's real state. See
        // docs/adr/0002-stripe-connect-payouts.md. Deployment note: Stripe
        // sends this for connected accounts only to a *Connect* webhook
        // endpoint (STRIPE_CONNECT_WEBHOOK_SECRET).
        //
        // Runs inside the controller's idempotency wrapper, so it is allowed
        // to throw: the event then stays unprocessed, the webhook answers
        // 5xx, and Stripe retries it, instead of the flags silently staying
        // stale.
        const account = event.data.object as Stripe.Account;
        const userId = await StripeConnectSvc.handleAccountUpdated(account);
        console.log(`✅ account.updated synced for ${account.id}`);
        // Onboarding just finished: pay what failed because it hadn't.
        if (userId && account.payouts_enabled) {
          await PayoutSvc.retryNotOnboardedForUser(userId);
        }
        break;
      }

      case "charge.dispute.created":
      case "charge.dispute.updated":
      case "charge.dispute.closed":
        // A chargeback. Recorded for admins; nothing is reversed
        // automatically (api#363). Idempotent by Stripe dispute id.
        await PaymentDisputeSvc.recordFromStripe(
          event.data.object as Stripe.Dispute,
        );
        break;

      default:
        console.log(`ℹ️ Unhandled event type ${event.type}`);
    }
  }

  /**
   * A payment that succeeded at Stripe: record it, link it, and confirm the
   * booking if it was still waiting to be paid for.
   *
   * Stripe delivers at least once and retries any delivery that is not answered
   * 2xx, so this has two jobs that pull against each other. It must be safe to
   * run again after a partial failure, and it must let a failure that a retry
   * could fix reach Stripe as a 5xx - swallowing it here is how a customer ends
   * up charged with a booking still "pending" and no retry ever coming.
   *
   * Idempotency comes from ordering. The PaymentIntent id is attached to the
   * payment (unique) BEFORE the payment is marked paid, so a run that dies in
   * between leaves a payment a retry can find by that id and finish, rather
   * than one a retry cannot tell from any other and would record a second time.
   *
   * A failure that is an AppError is a business outcome (the payment was
   * cancelled or expired, the booking is gone): running it again changes
   * nothing, so it is logged loudly for a person and the delivery is answered
   * as handled. Anything else is treated as transient and rethrown.
   *
   * An intent with no `metadata.bookingId` is not a booking payment: Stripe
   * Checkout (Event, partnership and sponsorship checkout) creates its own
   * intents, settled by `checkout.session.completed`; a booking change's price
   * difference (`bookingEditRequestId`) and an event change's
   * (`eventEditProposalId`, api#873) are settled by their own services. It is
   * acknowledged without a lookup; looking up an undefined id throws, which
   * answered 400 and made Stripe retry the delivery for days (api#413).
   */
  private static async settleSucceededIntent(
    paymentIntent: Stripe.PaymentIntent,
  ): Promise<void> {
    const bookingId = paymentIntent.metadata?.bookingId;

    // The price difference of a booking change (api#851): applied here too, so
    // a page that closed before confirming doesn't leave it paid and not made.
    const changeId = paymentIntent.metadata?.bookingEditRequestId;
    if (changeId) {
      const { default: BookingEditRequestSvc } =
        await import("../booking-edit-request/booking-edit-request.service");
      try {
        await BookingEditRequestSvc.settlePayment(changeId);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        console.error(
          "[PAYMENT-ATTENTION] A booking change's payment was not applied:",
          JSON.stringify({
            paymentIntentId: paymentIntent.id,
            bookingEditRequestId: changeId,
            reason: error.message,
            code: error.code,
          }),
        );
      }
      return;
    }

    // An event change's price difference (api#873): applied here too, so an
    // app that closed after paying doesn't leave it paid and not made.
    const proposalId = paymentIntent.metadata?.eventEditProposalId;
    if (proposalId) {
      const { default: EventEditSvc } =
        await import("../event-transaction/event-edit.service");
      try {
        await EventEditSvc.settlePayment(proposalId);
      } catch (error) {
        if (!(error instanceof AppError)) throw error;
        console.error(
          "[PAYMENT-ATTENTION] An event change's payment was not applied:",
          JSON.stringify({
            paymentIntentId: paymentIntent.id,
            eventEditProposalId: proposalId,
            reason: error.message,
            code: error.code,
          }),
        );
      }
      return;
    }

    if (!bookingId) {
      console.log(
        `ℹ️ PaymentIntent succeeded: ${paymentIntent.id} has no bookingId (not a booking payment); nothing to settle`,
      );
      return;
    }

    console.log(
      `✅ PaymentIntent succeeded: ${paymentIntent.id} for booking ${bookingId}`,
    );

    try {
      // A gear or service booking is paid on its own: settled the way its
      // success page confirms it (checked with Stripe, recorded, confirmed).
      // Looked up as an event booking it was "not found", so a payment
      // whose page never loaded stayed unapplied (api#666, audit INT-03).
      const kind = (await PayableRepo.find(bookingId))?.kind;
      if (kind === "asset") {
        await AssetBookingSvc.confirmPayment(
          bookingId,
          paymentIntent.id,
          "stripe",
          null,
        );
        return;
      }
      if (kind === "service") {
        await ServiceBookingSvc.confirmPayment(
          bookingId,
          paymentIntent.id,
          "stripe",
          null,
        );
        return;
      }

      // Cancelled before it landed: all of it goes back (api#964).
      if (await LatePaymentSvc.giveBack("event", bookingId, paymentIntent)) {
        return;
      }

      // Short or in another currency: kept, the booking left as it is, and a
      // person told below (api#559).
      const shortfall = await this.intentShortfall(bookingId, paymentIntent);
      if (shortfall) {
        await this.recordShortPayment(bookingId, paymentIntent);
        throw new AppError(
          `Payment does not cover the booking: ${shortfall}`,
          409,
          "SHORT_PAYMENT",
        );
      }

      // Loaded before anything is mutated, so the decisions below are made
      // against the state Stripe's delivery arrived at.
      const booking = await BookingRepo.findPaymentContext(bookingId);

      await this.recordIntentPayment(bookingId, paymentIntent);

      // Link the Stripe PaymentIntent id to the Booking (idempotent).
      if (booking && booking.stripePaymentId !== paymentIntent.id) {
        try {
          await BookingRepo.setStripePaymentId(bookingId, paymentIntent.id);
        } catch (err) {
          // A unique violation means another booking already holds this id:
          // permanent, so retrying is pointless. Anything else may pass.
          if (!isUniqueViolation(err)) throw err;
          console.error(
            "[PAYMENT-ATTENTION] stripePaymentId already belongs to another booking",
            { bookingId, paymentIntentId: paymentIntent.id },
          );
        }
      }

      // Paid, so no longer a payment under way (api#562).
      await this.paymentIntentPaid(bookingId, paymentIntent.id);

      // Confirm the booking and approve its lines, whichever branch above
      // recorded the payment: the one with no pending payment (the legacy
      // match flow) used to confirm without approving them (api#563). A
      // redelivery changes nothing and announces nothing.
      if (booking) await this.settleBooking(bookingId);
      // Cancelled since it was looked at above.
      await LatePaymentSvc.giveBack("event", bookingId, paymentIntent);
    } catch (error) {
      if (error instanceof AppError) {
        console.error(
          "[PAYMENT-ATTENTION] Stripe payment could not be applied - needs a person:",
          JSON.stringify({
            paymentIntentId: paymentIntent.id,
            bookingId,
            amount: paymentIntent.amount,
            currency: paymentIntent.currency,
            reason: error.message,
            code: error.code,
          }),
        );
        return;
      }
      throw error;
    }
  }

  /**
   * A card payment for a booking was declined (api#362). The booking's
   * payment is marked `failed` and linked to the PaymentIntent; the booking
   * itself stays unpaid. The payer can retry, and a success then settles the
   * same payment (`settleSucceededIntent`). Intents without
   * `metadata.bookingId` are not booking payments (see `settleSucceededIntent`).
   */
  private static async markIntentFailed(
    paymentIntent: Stripe.PaymentIntent,
  ): Promise<void> {
    const bookingId = paymentIntent.metadata?.bookingId;
    const reason = paymentIntent.last_payment_error?.message ?? "unknown";
    console.log(
      `❌ PaymentIntent failed: ${paymentIntent.id} for booking ${bookingId ?? "-"}: ${reason}`,
    );
    if (!bookingId) return;

    const recorded = await PaymentRepo.getPaymentByTransactionId(
      paymentIntent.id,
    );
    const target =
      recorded ??
      (await this.getBookingPayments(bookingId)).find(
        (p) => p.status === PaymentStatus.pending,
      );
    if (!target || target.status !== PaymentStatus.pending) return;

    if (target.providerReference !== paymentIntent.id) {
      await PaymentRepo.setTransactionId(target.id, paymentIntent.id);
    }
    await PaymentRepo.markFailed(target.id);
  }

  /**
   * Stripe refunded a charge, from our own refund flow or the dashboard.
   * `charge.refunded` is true only once the whole charge is refunded; a
   * partial refund arrives with it false and `amount_refunded` set (api#362).
   *
   * A full refund does not change the booking: our cancellation flow cancels
   * it itself, and a refund made in the Stripe dashboard on a booking that is
   * still on is a call for a person (owner decision, api#362).
   */
  private static async markChargeRefunded(
    charge: Stripe.Charge,
  ): Promise<void> {
    if (!charge.payment_intent || !(charge.amount_refunded > 0)) return;

    const piId =
      typeof charge.payment_intent === "string"
        ? charge.payment_intent
        : charge.payment_intent.id;

    // One made in Stripe's dashboard has no refund of ours yet (api#938).
    await OutsideRefundSvc.importFor(piId);
    const payment = await PaymentRepo.getPaymentByTransactionId(piId);
    if (!payment) return;

    const full = charge.refunded;
    const { count } = await PaymentRepo.markRefundStatus(payment.id, full);
    if (payment.assetBookingId || payment.serviceBookingId) return;
    if (!full || count === 0) return;

    const bookingId = payment.invoice?.items[0]?.sourceId;
    const booking = bookingId
      ? await BookingRepo.findPaymentContext(bookingId)
      : null;
    if (
      booking &&
      (booking.status === BookingStatus.pending ||
        booking.status === BookingStatus.confirmed ||
        booking.status === BookingStatus.active)
    ) {
      console.error(
        "[PAYMENT-ATTENTION] Payment fully refunded at Stripe but the booking is still on - check whether it should be cancelled:",
        JSON.stringify({
          bookingId,
          bookingStatus: booking.status,
          paymentId: payment.id,
          paymentIntentId: piId,
          amountRefunded: charge.amount_refunded,
          currency: charge.currency,
        }),
      );
    }
  }
}
