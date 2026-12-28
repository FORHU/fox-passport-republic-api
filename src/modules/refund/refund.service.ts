import Stripe from "stripe";
import { agreedPolicy } from "../cancellation-policy/agreed-policy";
import {
  ItemBookingStatus,
  Prisma,
  PaymentStatus,
  Refund,
  RefundStatus,
} from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { stillBookedShare } from "../pricing/booking-price-lines";
import { sendRefund, nextSendKey } from "./refund-outbox";
import { clawBackLineRefund } from "./line-refund-clawback";
import { hasRoomToRetry } from "./refund-room";
import { closeFailedRefund } from "./close-failed-refund";
import { itemPayments } from "./item-booking-refund";
import PaymentRepo from "../payment/payment.repository";
import EventCancellationRepo from "../payment/event-cancellation.repository";
import PayoutSvc from "../payout/payout.service";
import { STRIPE_SECRET_KEY } from "../../config";
import { conflict } from "../../utils/errors";
import { DEFAULT_CURRENCY, toStripeAmount } from "../../utils/currency";
import { formatCurrency } from "../../utils/pricing";
import {
  ITEM_OVER_CANCEL_MESSAGE,
  itemBookingIsOver,
  OPEN_STATUSES,
} from "../../utils/booking-status";
import { bookingLink, invoiceRefundLink } from "../../utils/notification-links";
import { sendRefundUpdateEmail } from "../../utils/emails/refund";
import NotificationService from "../notifications/user-notification.service";
import EventConflictSvc from "../event-transaction/event-conflict.service";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

interface CancellationRule {
  hoursBeforeEvent: number;
  refundPercent: number;
}

interface CancellationPolicy {
  rules: CancellationRule[];
}

/** What a gear or service booking's cancellation refund depends on. */
interface CancellableItemBooking {
  id: string;
  status: ItemBookingStatus;
  startAt: Date;
  /** When the booking ends; once passed it can't be cancelled (api#894). */
  endAt?: Date | null;
  totalAmount: Prisma.Decimal;
  paymentStatus: PaymentStatus;
  paymentTransactionId: string | null;
  policy: CancellationPolicy | null | undefined;
}

export default class RefundSvc {
  /**
   * Core policy-resolution logic.
   * Given the event start time and a cancellation policy, finds the best
   * matching rule and returns the refund percent that applies right now.
   *
   * Algorithm:
   *  1. hoursUntilEvent = (startAt - now) / 1h
   *  2. No policy at all (none configured, or one with no rules): a full
   *     refund until the booking starts, nothing after (DEC-001, owner
   *     2026-12-12). A Foxer who set no policy cannot keep a customer's
   *     money for a cancellation made before anything was delivered.
   *  3. Otherwise sort rules by hoursBefore DESC and take the first rule
   *     where hoursUntilEvent >= rule.hoursBefore
   *  4. If none match -> 0% refund: the policy the customer accepted says so
   *
   * `reason` is the line recorded on the refund, so every booking method
   * says the same thing for the same outcome.
   */
  static computeRefund(
    startAt: Date,
    policy: CancellationPolicy | null | undefined,
    now: Date = new Date(),
  ): {
    refundPercent: number;
    hoursUntilEvent: number;
    matchedRule: CancellationRule | null;
    reason: string;
  } {
    const hoursUntilEvent =
      (startAt.getTime() - now.getTime()) / (1000 * 60 * 60);

    if (!policy || !policy.rules || policy.rules.length === 0) {
      return hoursUntilEvent > 0
        ? {
            refundPercent: 100,
            hoursUntilEvent,
            matchedRule: null,
            reason: "No cancellation policy — full refund before the start",
          }
        : {
            refundPercent: 0,
            hoursUntilEvent,
            matchedRule: null,
            reason: "No cancellation policy — the booking has already started",
          };
    }

    const sortedRules = [...policy.rules].sort(
      (a, b) => b.hoursBeforeEvent - a.hoursBeforeEvent,
    );

    const matchedRule =
      sortedRules.find((rule) => hoursUntilEvent >= rule.hoursBeforeEvent) ??
      null;

    return {
      refundPercent: matchedRule ? matchedRule.refundPercent : 0,
      hoursUntilEvent,
      matchedRule,
      reason: matchedRule
        ? `${matchedRule.hoursBeforeEvent}h before = ${matchedRule.refundPercent}% refund`
        : "Too close to the start for any rule of the cancellation policy — 0% refund",
    };
  }

  /**
   * What the Citizen gets back for cancelling a gear or service booking: the
   * policy's share of what is still booked. What an earlier change already gave
   * back or kept is not refunded again (api#851). `cancelWithRefund` and its
   * preview both ask here, so they can't disagree.
   */
  static async itemCancelRefund(
    kind: "asset" | "service",
    booking: Pick<
      CancellableItemBooking,
      "id" | "startAt" | "totalAmount" | "policy"
    >,
    db: AppTransactionClient = prisma,
  ) {
    const { refundPercent, hoursUntilEvent, reason } = RefundSvc.computeRefund(
      booking.startAt,
      booking.policy,
    );
    const share = await RefundSvc.bookedShare(
      kind === "asset"
        ? { assetBookingId: booking.id }
        : { serviceBookingId: booking.id },
      db,
    );
    return {
      refundPercent,
      hoursUntilStart: hoursUntilEvent,
      reason,
      refundAmount: RefundSvc.refundFor(
        booking.totalAmount,
        undefined,
        refundPercent,
        share,
      ),
      stillBooked: RefundSvc.refundFor(
        booking.totalAmount,
        undefined,
        100,
        share,
      ),
    };
  }

  /**
   * What cancelling would do, without doing it (api#839). An estimate: the
   * policy is read against the clock again when the Citizen cancels.
   * `totalPaid` is what is paid now, less what earlier changes gave back.
   * `stillBooked` is what the percentage is of: less than `totalPaid` once a
   * change took something off and the policy kept part of its price.
   */
  static async itemCancelPreview(
    kind: "asset" | "service",
    booking: CancellableItemBooking,
  ) {
    const open = OPEN_STATUSES.some((s) => s === booking.status);
    const over = open && itemBookingIsOver(booking.endAt);
    const eligible = open && !over;
    const {
      refundPercent,
      hoursUntilStart,
      reason,
      refundAmount,
      stillBooked,
    } = await RefundSvc.itemCancelRefund(kind, booking);
    const isPaid =
      booking.paymentStatus === PaymentStatus.paid &&
      (await itemPayments(kind, booking)).length > 0;
    return {
      eligible,
      message: over
        ? ITEM_OVER_CANCEL_MESSAGE
        : !eligible
          ? `This booking is ${booking.status}, so it can't be cancelled`
          : isPaid
            ? reason
            : "Nothing has been paid, so there is nothing to refund",
      refundPercent: eligible ? refundPercent : 0,
      totalPaid: isPaid ? booking.totalAmount.toNumber() : 0,
      stillBooked: isPaid ? stillBooked.toDecimalPlaces(2).toNumber() : 0,
      estimatedRefund:
        eligible && isPaid ? refundAmount.toDecimalPlaces(2).toNumber() : 0,
      currency: "PHP",
      startAt: booking.startAt,
      hoursUntilStart: Math.round(hoursUntilStart * 10) / 10,
    };
  }

  /**
   * How much of each payment has already gone back (a change's difference, an
   * earlier partial refund): refunds that succeeded or are still settling, and
   * ones that failed, which are still owed and wait to be sent again
   * (api#927). A later refund can only give back what is left.
   */
  static async refundedByPayment(
    paymentIds: string[],
    db: AppTransactionClient = prisma,
  ): Promise<Map<string, Prisma.Decimal>> {
    if (paymentIds.length === 0) return new Map();
    const rows = await db.refund.findMany({
      where: { paymentId: { in: paymentIds } },
      select: { paymentId: true, amount: true },
    });
    const out = new Map<string, Prisma.Decimal>();
    for (const r of rows) {
      if (!r.paymentId) continue;
      out.set(
        r.paymentId,
        (out.get(r.paymentId) ?? new Prisma.Decimal(0)).add(r.amount),
      );
    }
    return out;
  }

  /** A payment that still holds money: a part refund leaves the rest on it. */
  static isRefundable(payment: { status: PaymentStatus }): boolean {
    return (
      payment.status === PaymentStatus.paid ||
      payment.status === PaymentStatus.partially_refunded
    );
  }

  /**
   * For a booking that was made smaller (api#851), the share of its price that
   * is still booked; null for any other. A cancellation refunds a percentage of
   * that, not of what was first paid.
   */
  static async bookedShare(
    of: Pick<
      Prisma.BookingPriceLineWhereInput,
      "assetBookingId" | "serviceBookingId" | "bookingId"
    >,
    db: AppTransactionClient = prisma,
  ): Promise<Prisma.Decimal | null> {
    const lines = await db.bookingPriceLine.findMany({ where: of });
    return lines.some((l) => l.kind === "reduction")
      ? stillBookedShare(lines)
      : null;
  }

  /**
   * A payment's refund at [percent], capped at what is left on it.
   * [bookedShare]: see `bookedShare`; the percentage is then of that share of
   * what is left.
   */
  static refundFor(
    amount: Prisma.Decimal,
    alreadyRefunded: Prisma.Decimal | undefined,
    percent: number,
    bookedShare: Prisma.Decimal | null = null,
  ): Prisma.Decimal {
    const left = amount.sub(alreadyRefunded ?? 0);
    if (left.lte(0)) return new Prisma.Decimal(0);
    if (bookedShare) {
      return left.mul(bookedShare).mul(percent).div(100).toDecimalPlaces(2);
    }
    return Prisma.Decimal.min(amount.mul(percent).div(100), left);
  }

  static async checkEligibility(bookingId: string, userId: string) {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      include: {
        event: {
          include: {
            template: {
              include: {
                cancellationPolicy: {
                  include: { rules: { orderBy: { hoursBeforeEvent: "desc" } } },
                },
              },
            },
            venueTransactions: {
              include: {
                venue: {
                  include: {
                    cancellationPolicy: {
                      include: {
                        rules: { orderBy: { hoursBeforeEvent: "desc" } },
                      },
                    },
                  },
                },
              },
            },
            serviceTransactions: {
              include: {
                service: {
                  include: {
                    cancellationPolicy: {
                      include: {
                        rules: { orderBy: { hoursBeforeEvent: "desc" } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!booking) throw new Error("Booking not found");
    if (booking.userId !== userId) throw new Error("Unauthorized");
    if (booking.status === "cancelled")
      throw new Error("Booking is already cancelled");

    const now = new Date();

    const policy = agreedPolicy(
      booking.cancellationPolicySnapshot,
      (booking.event.template?.cancellationPolicy ??
        booking.event.venueTransactions?.[0]?.venue?.cancellationPolicy ??
        booking.event.serviceTransactions?.[0]?.service?.cancellationPolicy) as
        CancellationPolicy | undefined,
    );

    const computed = RefundSvc.computeRefund(booking.startAt, policy, now);
    const { hoursUntilEvent, matchedRule } = computed;
    // A Supplier that was not replaced by its deadline refunds in full,
    // whatever the policy says (ADR 0010 decision 2).
    const fullRefund =
      hoursUntilEvent > 0 &&
      (await EventConflictSvc.fullRefundDue(booking.eventId, now));
    const refundPercent = fullRefund ? 100 : computed.refundPercent;

    let eligible = true;
    let message = "";

    if (hoursUntilEvent <= 0) {
      eligible = false;
      message = "Event has already started — cancellation is no longer allowed";
    } else if (fullRefund) {
      message = "Full refund — a Supplier was not replaced in time";
    } else if (!matchedRule) {
      // No rule applied: with no policy at all that is a full refund
      // (DEC-001); with a policy, it is too late for any of its rules.
      eligible = refundPercent > 0;
      message =
        refundPercent > 0
          ? "Full refund — this booking has no cancellation policy"
          : "No refund available under the applicable cancellation policy";
    } else {
      message =
        refundPercent > 0
          ? `${refundPercent}% refund — ${Math.round(hoursUntilEvent * 10) / 10}h before start`
          : "No refund available under the applicable cancellation policy";
    }

    const payments = (await PaymentRepo.getBookingPayments(bookingId)).filter(
      (p) => RefundSvc.isRefundable(p),
    );
    const totalPaid = payments.reduce(
      (sum, p) => sum.add(p.amount),
      new Prisma.Decimal(0),
    );
    // What already went back (a change's difference) is not refunded twice.
    const refunded = await RefundSvc.refundedByPayment(
      payments.map((p) => p.id),
    );
    const share = fullRefund
      ? null
      : await RefundSvc.bookedShare({ bookingId });
    const refundAt = (percent: number) =>
      payments.reduce(
        (sum, p) =>
          sum.add(
            RefundSvc.refundFor(p.amount, refunded.get(p.id), percent, share),
          ),
        new Prisma.Decimal(0),
      );
    const estimatedRefund = refundAt(refundPercent);

    return {
      eligible,
      message,
      refundPercent,
      fullRefund,
      totalPaid,
      // What the percentage is of, once earlier changes are taken off.
      stillBooked: refundAt(100).toDecimalPlaces(2).toNumber(),
      estimatedRefund,
      startAt: booking.startAt,
      hoursUntilStart: Math.round(hoursUntilEvent * 10) / 10,
    };
  }

  static async getFailedRefunds() {
    // No separate "resolved" flag any more — `retryRefund`/`resolveManual`
    // both move a refund's status away from `failed` on success, so a plain
    // status filter already is the unresolved list.
    return prisma.refund.findMany({
      where: {
        status: RefundStatus.failed,
      },
      include: {
        booking: {
          include: {
            user: { select: { id: true, name: true, email: true } },
            event: { select: { id: true, name: true, startAt: true } },
          },
        },
        payment: true,
      },
      orderBy: { createdAt: "desc" },
    });
  }

  static async getFailureReason(refundId: string) {
    const refund = await prisma.refund.findUnique({
      where: { id: refundId },
      include: {
        booking: {
          include: {
            user: { select: { id: true, name: true, email: true } },
          },
        },
        payment: true,
      },
    });
    if (!refund) throw new Error("Refund not found");

    let stripeFailureDetail: Record<string, unknown> | null = null;

    if (refund.providerReference) {
      try {
        const sr = await stripe.refunds.retrieve(refund.providerReference);
        stripeFailureDetail = {
          id: sr.id,
          status: sr.status,
          failure_reason: sr.failure_reason,
          failure_balance_transaction: sr.failure_balance_transaction,
        };
        if (sr.status === "succeeded") {
          await prisma.refund.update({
            where: { id: refundId },
            data: { status: RefundStatus.succeeded },
          });
          await EventCancellationRepo.refundChanged(refund);
          await clawBackLineRefund(refund);
        }
      } catch {
        // Stripe lookup failed — proceed with local data
      }
    }

    return {
      refund,
      stripeDetail: stripeFailureDetail,
    };
  }

  static async retryRefund(refundId: string, _adminId: string) {
    const refund = await prisma.refund.findUnique({
      where: { id: refundId },
      include: {
        payment: true,
        assetBooking: { select: { paymentTransactionId: true } },
        serviceBooking: { select: { paymentTransactionId: true } },
      },
    });
    if (!refund) throw new Error("Refund not found");
    if (refund.status !== "failed")
      throw new Error("Only failed refunds can be retried");

    // A gear or service booking is paid on the booking itself, so it has no
    // Payment row (api#788).
    const providerReference =
      refund.payment?.providerReference ??
      refund.assetBooking?.paymentTransactionId ??
      refund.serviceBooking?.paymentTransactionId ??
      refund.providerIntent;
    if (!providerReference?.startsWith("pi_")) {
      throw new Error("No Stripe PaymentIntent to refund");
    }
    await RefundSvc.refuseIfSentUnseen(refund, providerReference);

    // The retry wins before any money moves: a second one at the same moment
    // finds the refund no longer failed and refunds nothing (api#788). From here
    // it is a queued refund like any other. The key names the failure being
    // retried, so a later retry of a new failure is a new call.
    const claimed = await prisma.$transaction(async (tx) => {
      // The payment first, so two refunds of it can't both find room.
      if (refund.paymentId) {
        await tx.$executeRaw`SELECT id FROM payments WHERE id = ${refund.paymentId} FOR UPDATE`;
      }
      if (!(await hasRoomToRetry(refund, tx))) {
        throw conflict(
          "This money already went back another way, so sending this refund would pay it twice. Reject it to close it.",
          "REFUND_ALREADY_COVERED",
        );
      }
      return tx.refund.updateMany({
        where: { id: refundId, status: RefundStatus.failed },
        data: {
          status: RefundStatus.pending,
          providerIntent: providerReference,
          providerReference: null,
          sendKey: nextSendKey(refund, refund.updatedAt),
          // Not the first: one that got through without us knowing is looked
          // for at Stripe before it is sent again.
          attempts: 1,
          lastError: null,
          nextAttemptAt: new Date(),
        },
      });
    });
    if (claimed.count === 0) {
      throw new Error("Only failed refunds can be retried");
    }
    await EventCancellationRepo.refundChanged(refund);

    const updated = await sendRefund(refundId);
    if (updated.lastError) {
      throw new Error(
        updated.status === RefundStatus.failed
          ? `Retry failed: ${updated.lastError}`
          : `Retry outcome is unknown; refund remains pending for reconciliation: ${updated.lastError}`,
      );
    }
    return updated;
  }

  /**
   * One made in Stripe's dashboard, or before refunds carried our id, may be
   * this very money: only a person can tell (api#927).
   */
  private static async refuseIfSentUnseen(refund: Refund, intent: string) {
    const { data } = await stripe.refunds.list({
      payment_intent: intent,
      limit: 100,
    });
    const amount = toStripeAmount(
      refund.amount.toNumber(),
      refund.currency ?? DEFAULT_CURRENCY,
    );
    const unnamed = data.filter(
      (r) =>
        r.amount === amount &&
        r.status !== "failed" &&
        r.status !== "canceled" &&
        !r.metadata?.refundId,
    );
    if (unnamed.length === 0) return;
    const known = await prisma.refund.findMany({
      where: { providerReference: { in: unnamed.map((r) => r.id) } },
      select: { providerReference: true },
    });
    const stray = unnamed.find(
      (r) => !known.some((k) => k.providerReference === r.id),
    );
    if (stray) {
      throw conflict(
        `Stripe already has a refund of the same amount that isn't in our records (${stray.id}). Check it in Stripe before this one is sent.`,
        "REFUND_MAYBE_SENT",
      );
    }
  }

  static async resolveManual(refundId: string, adminId: string, notes: string) {
    const refund = await prisma.refund.findUnique({
      where: { id: refundId },
      include: { payment: true },
    });
    if (!refund) throw new Error("Refund not found");

    // No `resolved`/`resolvedBy`/`resolvedAt`/`adminNotes` columns any more —
    // moving status to `succeeded` is itself the resolution (see
    // `getFailedRefunds`); the admin id and note are audit-logged only.
    console.log(
      `Refund ${refundId} manually resolved by admin ${adminId}: ${notes}`,
    );

    const updated = await closeFailedRefund(refundId, { given: true });

    if (refund.payment) {
      await PaymentRepo.markRefundStatusFromRefunds(refund.payment.id);
    }
    // At zero the same money went back in another refund, which has done this.
    if (updated.amount.gt(0)) {
      await PayoutSvc.reconcileItemRefund(updated);
      await clawBackLineRefund(updated);
    }

    return updated;
  }

  /**
   * A `Refund` row can now come from any of five places (the venue/event
   * `Booking` flow, provider- or citizen-cancelled Asset/Service bookings,
   * or an Invoice-item refund from `EventCheckoutSvc.cancelEvent`/
   * `PartnershipCheckoutSvc.cancelSponsorship`) — this fetches whichever
   * one applies so the two webhook handlers below don't need to know which
   * kind they're looking at.
   */
  /**
   * Stripe may tell us about a queued refund before our own call has answered,
   * or when its answer was lost: the row's id is on the refund.
   */
  private static async linkQueued(refund: Stripe.Refund) {
    const id = refund.metadata?.refundId;
    if (!id) return;
    await prisma.refund.updateMany({
      where: { id, providerReference: null, status: RefundStatus.pending },
      data: { providerReference: refund.id },
    });
  }

  private static async findEnrichedRefund(providerReference: string) {
    return prisma.refund.findFirst({
      where: { providerReference },
      include: {
        booking: {
          include: {
            user: { select: { id: true, email: true } },
            event: { select: { name: true } },
          },
        },
        assetBooking: {
          include: {
            user: { select: { id: true, email: true } },
            asset: { select: { name: true } },
          },
        },
        serviceBooking: {
          include: {
            user: { select: { id: true, email: true } },
            service: { select: { name: true } },
          },
        },
        invoiceItem: {
          include: {
            invoice: {
              include: { payer: { select: { id: true, email: true } } },
            },
          },
        },
        payment: true,
      },
    });
  }

  private static resolveRefundRecipient(
    existing: NonNullable<
      Awaited<ReturnType<typeof RefundSvc.findEnrichedRefund>>
    >,
  ): { userId: string; email: string; label: string; link: string } | null {
    if (existing.booking?.user) {
      return {
        userId: existing.booking.user.id,
        email: existing.booking.user.email,
        label: existing.booking.event?.name ?? "your booking",
        link: bookingLink(existing.booking.id),
      };
    }
    if (existing.assetBooking?.user) {
      return {
        userId: existing.assetBooking.user.id,
        email: existing.assetBooking.user.email,
        label: existing.assetBooking.asset?.name ?? "your booking",
        link: `/booking/fulfillment/asset/${existing.assetBookingId}`,
      };
    }
    if (existing.serviceBooking?.user) {
      return {
        userId: existing.serviceBooking.user.id,
        email: existing.serviceBooking.user.email,
        label: existing.serviceBooking.service?.name ?? "your booking",
        link: `/booking/fulfillment/service/${existing.serviceBookingId}`,
      };
    }
    if (existing.invoiceItem?.invoice?.payer) {
      return {
        userId: existing.invoiceItem.invoice.payer.id,
        email: existing.invoiceItem.invoice.payer.email,
        label: "your payment",
        link: invoiceRefundLink(existing.invoiceItem),
      };
    }
    return null;
  }

  static async handleWebhookRefundFailed(event: Stripe.Event) {
    const refund = event.data.object as Stripe.Refund;
    if (!refund.id) return;

    // No `failureReason`/`failureCode` columns any more — the webhook
    // payload's own `failure_reason` is logged, not persisted.
    console.error(
      `Refund webhook reported failure for ${refund.id}: ${refund.failure_reason ?? "unknown"}`,
    );
    // Matched by Stripe's own id only, never by the row named on the refund:
    // Stripe can repeat this after the refund was sent again, and it must not
    // fail the new one (api#927). A refund whose answer we lost is asked about
    // by the sweep.
    const { count } = await prisma.refund.updateMany({
      where: {
        providerReference: refund.id,
        status: { not: RefundStatus.failed },
      },
      data: {
        status: RefundStatus.failed,
        nextAttemptAt: null,
      },
    });
    if (count === 0) return;

    const existing = await this.findEnrichedRefund(refund.id);
    if (!existing) return;
    await EventCancellationRepo.refundChanged(existing);
    const recipient = this.resolveRefundRecipient(existing);
    if (!recipient) return;

    sendRefundUpdateEmail({
      to: recipient.email,
      eventName: recipient.label,
      bookingId: existing.id,
      refundAmount: formatCurrency(existing.amount),
      status: "failed",
      failureReason: refund.failure_reason ?? undefined,
    });

    NotificationService.create({
      userId: recipient.userId,
      type: "PAYOUT",
      title: "Refund failed",
      message: `Your refund of ${formatCurrency(existing.amount)} for ${recipient.label} failed.`,
      metadata: { link: recipient.link },
    }).catch((e) => console.error("Failed to create refund notification", e));
  }

  static async handleWebhookRefundSucceeded(event: Stripe.Event) {
    const refund = event.data.object as Stripe.Refund;
    if (!refund.id) return;

    let existing = await this.findEnrichedRefund(refund.id);
    if (!existing || existing.status === RefundStatus.failed) {
      if (!existing && !refund.metadata?.refundId) return;
      // Late or out of order: the refund may have failed since, and ours been
      // sent again. Only what Stripe says now counts (api#927).
      const live = await stripe.refunds.retrieve(refund.id);
      if (live.status !== "succeeded") return;
      await this.linkQueued(refund);
      existing = await this.findEnrichedRefund(refund.id);
    }
    if (!existing) return;

    // As it was read: a failure or a retry that landed since wins (api#927).
    const { count } = await prisma.refund.updateMany({
      where: {
        id: existing.id,
        providerReference: refund.id,
        status: existing.status,
      },
      data: { status: RefundStatus.succeeded, nextAttemptAt: null },
    });
    if (count === 0) return;

    if (existing.payment) {
      await PaymentRepo.markRefundStatusFromRefunds(existing.payment.id);
    }
    await EventCancellationRepo.refundChanged(existing);
    await PayoutSvc.reconcileItemRefund(existing);
    await clawBackLineRefund(existing);

    const recipient = this.resolveRefundRecipient(existing);
    if (!recipient) return;

    sendRefundUpdateEmail({
      to: recipient.email,
      eventName: recipient.label,
      bookingId: existing.id,
      refundAmount: formatCurrency(existing.amount),
      status: "succeeded",
    });

    NotificationService.create({
      userId: recipient.userId,
      type: "PAYOUT",
      title: "Refund succeeded",
      message: `Your refund of ${formatCurrency(existing.amount)} for ${recipient.label} has been processed.`,
      metadata: { link: recipient.link },
    }).catch((e) => console.error("Failed to create refund notification", e));
  }
}
