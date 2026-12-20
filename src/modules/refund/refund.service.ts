import Stripe from "stripe";
import { agreedPolicy } from "../cancellation-policy/agreed-policy";
import {
  ItemBookingStatus,
  Prisma,
  PaymentStatus,
  RefundStatus,
} from "@prisma/client";
import { prisma } from "../../utils/prisma";
import PaymentRepo from "../payment/payment.repository";
import PayoutSvc from "../payout/payout.service";
import { STRIPE_SECRET_KEY } from "../../config";
import { toStripeCents, formatCurrency } from "../../utils/pricing";
import { OPEN_STATUSES } from "../../utils/booking-status";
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
  status: ItemBookingStatus;
  startAt: Date;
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
   * What the Citizen gets back for cancelling a gear or service booking.
   * `cancelWithRefund` and its preview both ask here, so they can't disagree.
   * `paidAmount` is null when there is no card payment to refund.
   */
  static itemCancelRefund(
    booking: Omit<CancellableItemBooking, "status">,
    now: Date = new Date(),
  ) {
    const { refundPercent, hoursUntilEvent, reason } = RefundSvc.computeRefund(
      booking.startAt,
      booking.policy,
      now,
    );
    const isPaid =
      booking.paymentStatus === PaymentStatus.paid &&
      !!booking.paymentTransactionId?.startsWith("pi_");
    return {
      refundPercent,
      hoursUntilStart: hoursUntilEvent,
      reason,
      paidAmount: isPaid ? booking.totalAmount : null,
      refundAmount: isPaid
        ? booking.totalAmount.mul(refundPercent).div(100)
        : new Prisma.Decimal(0),
    };
  }

  /**
   * What cancelling would do, without doing it (api#839). An estimate: the
   * policy is read against the clock again when the Citizen cancels.
   */
  static itemCancelPreview(
    booking: CancellableItemBooking,
    now: Date = new Date(),
  ) {
    const eligible = OPEN_STATUSES.some((s) => s === booking.status);
    const { refundPercent, hoursUntilStart, reason, paidAmount, refundAmount } =
      RefundSvc.itemCancelRefund(booking, now);
    const money = (amount: Prisma.Decimal) =>
      toStripeCents(amount.toNumber()) / 100;
    return {
      eligible,
      message: !eligible
        ? `This booking is ${booking.status}, so it can't be cancelled`
        : paidAmount
          ? reason
          : "Nothing has been paid, so there is nothing to refund",
      refundPercent: eligible ? refundPercent : 0,
      totalPaid: paidAmount ? money(paidAmount) : 0,
      estimatedRefund: eligible ? money(refundAmount) : 0,
      currency: "PHP",
      startAt: booking.startAt,
      hoursUntilStart: Math.round(hoursUntilStart * 10) / 10,
    };
  }

  /**
   * How much of each payment has already gone back (a change's difference, an
   * earlier partial refund): refunds that succeeded or are still settling,
   * not ones that failed. A later refund can only give back what is left.
   */
  static async refundedByPayment(
    paymentIds: string[],
  ): Promise<Map<string, Prisma.Decimal>> {
    if (paymentIds.length === 0) return new Map();
    const rows = await prisma.refund.findMany({
      where: {
        paymentId: { in: paymentIds },
        status: { in: [RefundStatus.succeeded, RefundStatus.pending] },
      },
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

  /** A payment's refund at [percent], capped at what is left on it. */
  static refundFor(
    amount: Prisma.Decimal,
    alreadyRefunded: Prisma.Decimal | undefined,
    percent: number,
  ): Prisma.Decimal {
    const left = amount.sub(alreadyRefunded ?? 0);
    if (left.lte(0)) return new Prisma.Decimal(0);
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
      (p) => p.status === PaymentStatus.paid,
    );
    const totalPaid = payments.reduce(
      (sum, p) => sum.add(p.amount),
      new Prisma.Decimal(0),
    );
    // What already went back (a change's difference) is not refunded twice.
    const refunded = await RefundSvc.refundedByPayment(
      payments.map((p) => p.id),
    );
    const estimatedRefund = payments.reduce(
      (sum, p) =>
        sum.add(
          RefundSvc.refundFor(p.amount, refunded.get(p.id), refundPercent),
        ),
      new Prisma.Decimal(0),
    );

    return {
      eligible,
      message,
      refundPercent,
      fullRefund,
      totalPaid,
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
      refund.serviceBooking?.paymentTransactionId;
    if (!providerReference?.startsWith("pi_")) {
      throw new Error("No Stripe PaymentIntent to refund");
    }

    // The retry wins before any money moves: a second one at the same moment
    // finds the refund no longer failed and refunds nothing (api#788).
    const claimed = await prisma.refund.updateMany({
      where: { id: refundId, status: RefundStatus.failed },
      data: { status: RefundStatus.pending },
    });
    if (claimed.count === 0) {
      throw new Error("Only failed refunds can be retried");
    }

    let sr: Stripe.Response<Stripe.Refund>;
    try {
      // Keyed by the failure being retried, so a second request for the same
      // one gets the same Stripe refund while a later retry of a new failure
      // is a new call.
      sr = await stripe.refunds.create(
        {
          payment_intent: providerReference,
          amount: toStripeCents(refund.amount.toNumber()),
        },
        {
          idempotencyKey: `refund-retry-${refundId}-${refund.updatedAt.getTime()}`,
        },
      );
    } catch (e: unknown) {
      const err = e as Error & { code?: string; statusCode?: number | null };
      // A transport timeout, 408, 409, or 5xx can happen after Stripe has
      // accepted the refund. Keep the claim pending so a new attempt cannot
      // use a new key and pay twice; it needs reconciliation against Stripe.
      const statusCode = err.statusCode;
      const outcomeIsUnknown =
        typeof statusCode !== "number" ||
        statusCode === 408 ||
        statusCode === 409 ||
        statusCode >= 500;

      if (!outcomeIsUnknown) {
        // A definite client-side rejection did not create a refund, so return
        // to failed and allow a later admin retry with a new attempt key.
        await prisma.refund.updateMany({
          where: { id: refundId, status: RefundStatus.pending },
          data: { status: RefundStatus.failed },
        });
      }

      console.error(
        `Refund retry failed for ${refundId}: ${err.message}`,
        err.code,
      );
      if (outcomeIsUnknown) {
        throw new Error(
          `Retry outcome is unknown; refund remains pending for reconciliation: ${err.message}`,
        );
      }
      throw new Error(`Retry failed: ${err.message}`);
    }

    const newRefundStatus =
      sr.status === "succeeded"
        ? RefundStatus.succeeded
        : sr.status === "failed"
          ? RefundStatus.failed
          : RefundStatus.pending;

    const updated = await prisma.refund.update({
      where: { id: refundId },
      data: {
        status: newRefundStatus,
        providerReference: sr.id,
      },
    });

    if (newRefundStatus === RefundStatus.succeeded && refund.payment) {
      // Through the repository, which retires the cached booking: payments
      // are part of it, and the citizen is watching this one.
      await PaymentRepo.markRefundStatusFromRefunds(refund.payment.id);
    }

    return updated;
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

    const updated = await prisma.refund.update({
      where: { id: refundId },
      data: {
        status: RefundStatus.succeeded,
      },
    });

    if (refund.payment) {
      await PaymentRepo.markRefundStatusFromRefunds(refund.payment.id);
    }
    await PayoutSvc.reconcileItemRefund(refund);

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
    await prisma.refund.updateMany({
      where: { providerReference: refund.id },
      data: {
        status: RefundStatus.failed,
      },
    });

    const existing = await this.findEnrichedRefund(refund.id);
    if (!existing) return;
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

    const existing = await this.findEnrichedRefund(refund.id);
    if (!existing) return;

    await prisma.refund.update({
      where: { id: existing.id },
      data: { status: RefundStatus.succeeded },
    });

    if (existing.payment) {
      await PaymentRepo.markRefundStatusFromRefunds(existing.payment.id);
    }
    await PayoutSvc.reconcileItemRefund(existing);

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
