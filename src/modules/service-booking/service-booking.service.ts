import LatePaymentSvc, { paidTooLate } from "../refund/late-payment.service";
import {
  agreedPolicy,
  itemPolicySnapshot,
} from "../cancellation-policy/agreed-policy";
import ServiceBookingRepo from "./service-booking.repository";
import { prisma } from "../../utils/prisma";
import { manilaDay } from "../../utils/manila-day";
import {
  Prisma,
  ServiceBooking,
  BillingRate,
  ItemBookingStatus,
  RefundStatus,
} from "@prisma/client";
import { formatCurrency } from "../../utils/pricing";
import {
  readSessions,
  sessionPeriods,
  sessionSpan,
  type ServiceSession,
} from "./service-sessions";
import { PLATFORM_FEE_PERCENT } from "../../config";
import PayoutSvc from "../payout/payout.service";
import NotificationService from "../notifications/user-notification.service";
import PricingSvc from "../pricing/pricing.service";
import PromotionSvc from "../promotion/promotion.service";
import RefundSvc from "../refund/refund.service";
import { verifyItemPayment } from "../payment/item-payment";
import {
  noticeItemBookingDisputed,
  noticeItemBookingLapsed,
  noticeItemBookingPaid,
} from "../payment/item-booking-notices";
import { PENDING_PAYMENT_TTL_MS } from "../payment/payment.repository";
import { AppError, notFound } from "../../utils/errors";
import {
  assertQuotedTotal,
  buildPriceQuote,
  type PriceQuote,
} from "../pricing/price-quote";
import { originalPriceLines } from "../pricing/booking-price-lines";
import {
  cancelItemBooking,
  refundItemBooking,
} from "../refund/item-booking-refund";
import { voidOpenChanges } from "../booking-edit-request/open-changes";
import {
  cannotChangeTo,
  ITEM_COMPLETE_TOO_EARLY_MESSAGE,
  ITEM_OVER_CANCEL_MESSAGE,
  itemBookingIsOver,
  statusesBefore,
} from "../../utils/booking-status";
import AvailabilitySvc from "../availability/availability.service";
import { sendBookingConfirmationEmail } from "../../utils/emails/confirmation";
import {
  findProviderEngagements,
  providerBlockedDays,
} from "../availability/provider-schedule";
import {
  blockedDayKeys,
  findBlockedRanges,
} from "../availability/foxer-unavailability";
import {
  announceToAdmins,
  announceToUser,
} from "../../infrastructure/socket/invalidate";

/** Mirrors `announceBookingChanged` in asset-booking.service.ts. */
function announceBookingChanged(
  bookerId: string | null | undefined,
  ownerId: string | null | undefined,
) {
  announceToUser(bookerId, "bookings");
  if (ownerId && ownerId !== bookerId) announceToUser(ownerId, "bookings");
  announceToAdmins("bookings");
}

/**
 * The booking, for someone who has a part in it: the person who booked or the
 * service's owner. Anyone else gets the same error as a missing booking, as
 * GET /:id answers, so these routes can't confirm that an id exists
 * (api#899). Each method still checks which of the two may act.
 */
function forParty<
  T extends {
    userId: string;
    service?: { ownerId?: string | null; owner?: { id: string } | null } | null;
  },
>(booking: T | null, userId: string): T {
  const ownerId = booking?.service?.ownerId ?? booking?.service?.owner?.id;
  if (!booking || (booking.userId !== userId && ownerId !== userId)) {
    throw new Error("Service booking not found");
  }
  return booking;
}

/**
 * The quote for a service booking: its periods are the sessions' periods
 * (`sessionPeriods`: each session for hourly and daily rates, shared periods
 * for weekly and longer, api#916), and it lists the sessions (api#857). One session is the quote it always was.
 */
function sessionsQuote(
  service: {
    price: Prisma.Decimal;
    billingRate: BillingRate;
    currency: string;
  },
  pricing: Parameters<typeof buildPriceQuote>[0]["pricing"],
  sessions: ServiceSession[],
): PriceQuote & { sessions: { startAt: string; endAt: string }[] } {
  const span = sessionSpan(sessions);
  return {
    ...buildPriceQuote({
      pricing,
      currency: service.currency,
      billingRate: service.billingRate,
      unitPrice: service.price,
      periods: sessionPeriods(sessions, service.billingRate),
      startAt: span.startAt,
      endAt: span.endAt,
    }),
    sessions: sessions.map((s) => ({
      startAt: s.startAt.toISOString(),
      endAt: s.endAt.toISOString(),
    })),
  };
}

export default class ServiceBookingSvc {
  private static async requireVerifiedIdentity(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isEmailVerified: true },
    });

    if (!user) {
      throw new Error("User not found");
    }

    if (user.isEmailVerified !== true) {
      throw new Error("Please verify your email address before booking");
    }
  }

  /**
   * The booking calendar for one service. A provider is one person across
   * all their services, so `bookedDates` covers every booking they hold, not
   * just this service's; `travelBlockedDates` are the days either side of a
   * booking in a different city from `location` (all of them while the
   * citizen hasn't said where their event is). `blockedDates` are the days
   * the provider marked themselves unavailable. See provider-schedule and
   * foxer-unavailability.
   *
   * Only a service that can be booked has a public calendar: one that's
   * paused, archived, still in review or deleted answers "not found" — except
   * to its owner (`viewerId`), whose dashboard still shows it.
   */
  static async getAvailability(
    serviceId: string,
    location: string | null,
    viewerId: string | null = null,
  ) {
    const service = await prisma.service.findUnique({
      where: { id: serviceId },
      select: { ownerId: true, status: true, deletedAt: true },
    });
    if (
      !service ||
      service.deletedAt ||
      (service.status !== "available" && service.ownerId !== viewerId)
    )
      throw new Error("Service not found");
    const now = new Date();
    const window = {
      start: new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000),
      end: new Date(now.getFullYear() + 3, 0, 1),
    };
    const [engagements, blockedRanges] = await Promise.all([
      findProviderEngagements(prisma, service.ownerId, window),
      findBlockedRanges(prisma, service.ownerId, window.start, window.end),
    ]);
    const { booked, travel } = providerBlockedDays(
      engagements,
      location ? { text: location } : null,
    );
    const today = manilaDay(now);
    return {
      bookedDates: booked.filter((d) => d >= today),
      travelBlockedDates: travel.filter((d) => d >= today),
      blockedDates: blockedDayKeys(blockedRanges, { from: today }),
    };
  }

  /**
   * A booking — or a price for one — only for a service its owner offers
   * right now. `deletedAt` alone let a paused, archived, draft or rejected
   * service be booked by anyone holding its id.
   */
  private static async findBookableService(serviceId: string) {
    const service = await prisma.service.findUnique({
      where: { id: serviceId },
    });
    if (!service || service.deletedAt)
      throw new Error("Service not found or unavailable");
    if (service.status !== "available")
      throw new AppError(
        "This service isn't currently offered",
        409,
        "LISTING_UNAVAILABLE",
      );
    return service;
  }

  /** Shared by `create` and `previewPrice` — see AssetBookingSvc.priceAssetBooking's comment. */
  private static async priceServiceBooking(
    service: {
      id: string;
      price: { toNumber(): number };
      billingRate: BillingRate;
      ownerId: string;
      category: string;
    },
    sessions: ServiceSession[],
    userId: string,
    voucherCode?: string,
  ) {
    // api#857: the sessions' periods, not the gaps between them; weekly and
    // longer rates share periods between sessions (api#916).
    const itemsTotal =
      service.price.toNumber() * sessionPeriods(sessions, service.billingRate);

    let discountAmount = 0;
    let voucherId: string | null = null;
    let voucherCodeResolved: string | null = null;
    const voucherContext = {
      transactionType: "service",
      category: service.category,
      userId,
      serviceId: service.id,
    };
    if (voucherCode) {
      const validated = await PricingSvc.validateAndCalculateVoucher(
        voucherCode,
        itemsTotal,
        voucherContext,
      );
      discountAmount = validated.discountAmount;
      voucherId = validated.voucher.id;
      voucherCodeResolved = validated.voucher.code;
    } else {
      const auto = await PricingSvc.findAutoApplyDiscount(
        itemsTotal,
        voucherContext,
      );
      if (auto) {
        discountAmount = auto.discountAmount;
        voucherId = auto.voucher.id;
        voucherCodeResolved = auto.voucher.code;
      }
    }
    const discountedItemsTotal = itemsTotal - discountAmount;

    const { default: PassportSvc } =
      await import("../passport/passport.service");
    const ownerHasLowerFees = await PassportSvc.hasPerk(
      service.ownerId,
      "service_lower_fees",
    );
    const pricingRule = await PricingSvc.resolvePricingRule(voucherContext);
    const feePct = ownerHasLowerFees
      ? 0
      : pricingRule?.percentage
        ? pricingRule.percentage.toNumber()
        : PLATFORM_FEE_PERCENT;
    const fixedFee = ownerHasLowerFees
      ? 0
      : pricingRule?.fixedAmount
        ? pricingRule.fixedAmount.toNumber()
        : 0;
    const platformFeeAmount = discountedItemsTotal * (feePct / 100) + fixedFee;
    const totalAmount = discountedItemsTotal + platformFeeAmount;

    return {
      itemsTotal,
      discountAmount,
      voucherId,
      voucherCode: voucherCodeResolved,
      platformFeeAmount,
      totalAmount,
      feePercent: feePct,
      fixedFee,
    };
  }

  /** Live price preview for the checkout screen — computes but never persists. */
  static async previewPrice(data: {
    serviceId: string;
    userId: string;
    scheduledDate?: string;
    endDate?: string;
    sessions?: { startAt: string; endAt: string }[];
    voucherCode?: string;
  }) {
    const service = await this.findBookableService(data.serviceId);
    const sessions = readSessions(data);

    const pricing = await this.priceServiceBooking(
      service,
      sessions,
      data.userId,
      data.voucherCode,
    );
    return sessionsQuote(service, pricing, sessions);
  }

  // NOTE: totalAmount is never accepted from the client — always computed
  // server-side from the service's own price/billingRate. See
  // docs/adr/0001-host-markup-and-server-computed-event-total.md
  static async create(data: {
    serviceId: string;
    userId: string;
    scheduledDate?: string;
    endDate?: string;
    /** api#857: separate sessions, in place of one scheduledDate–endDate. */
    sessions?: { startAt: string; endAt: string }[];
    guestCount?: number;
    location: string;
    notes?: string;
    voucherCode?: string;
    /** The total the person was shown; refused when it is no longer right. */
    quotedTotal?: number;
  }) {
    await this.requireVerifiedIdentity(data.userId);

    const service = await this.findBookableService(data.serviceId);
    const sessions = readSessions(data);
    const { startAt: scheduledDate, endAt: endDate } = sessionSpan(sessions);

    const pricing = await this.priceServiceBooking(
      service,
      sessions,
      data.userId,
      data.voucherCode,
    );
    assertQuotedTotal(data.quotedTotal, () =>
      sessionsQuote(service, pricing, sessions),
    );

    const booking = await prisma.$transaction(async (tx) => {
      // api#857: each session is checked on its own, so the provider is
      // only reserved for the sessions.
      await AvailabilitySvc.reserve(
        tx,
        sessions.map((s) => ({
          kind: "service" as const,
          itemId: data.serviceId,
          dateRange: { start: s.startAt, end: s.endAt },
          location: data.location,
        })),
      );

      return ServiceBookingRepo.create(
        {
          serviceId: data.serviceId,
          // api#710: the policy the customer agrees to now stays with the booking.
          cancellationPolicySnapshot: await itemPolicySnapshot(
            "service",
            data.serviceId,
            tx,
          ),
          userId: data.userId,
          scheduledDate,
          // An older app's same-day booking keeps no end, as before.
          endDate: data.sessions || data.endDate ? endDate : undefined,
          sessions,
          guestCount: data.guestCount,
          location: data.location,
          notes: data.notes,
          totalAmount: pricing.totalAmount,
          platformFeeAmount: pricing.platformFeeAmount,
          discountAmount: pricing.discountAmount,
          voucherId: pricing.voucherId,
          priceLines: originalPriceLines({
            ...pricing,
            unitPrice: service.price,
            billingRate: service.billingRate,
            units: sessionPeriods(sessions, service.billingRate),
          }),
        },
        tx,
      );
    });

    announceBookingChanged(data.userId, service.ownerId);
    return booking;
  }

  static async getAll(filters?: {
    userId?: string;
    ownerId?: string;
    participantId?: string;
    status?: string;
  }) {
    return ServiceBookingRepo.findAll({
      userId: filters?.userId,
      ownerId: filters?.ownerId,
      participantId: filters?.participantId,
      status: filters?.status as ItemBookingStatus | undefined,
    });
  }

  static async getById(id: string) {
    const booking = await ServiceBookingRepo.findById(id);
    if (!booking) throw new Error("Service booking not found");
    return booking;
  }

  /**
   * `requesterId` is the person confirming from the success page, or `null`
   * when Stripe's signed `payment_intent.succeeded` settles it, so a
   * payment whose page never loaded is still applied (api#666, audit
   * INT-03).
   */
  static async confirmPayment(
    id: string,
    transactionId: string,
    method: string,
    requesterId: string | null,
  ) {
    const booking = await ServiceBookingRepo.findById(id);
    if (!booking) throw new Error("Service booking not found");
    // Stripe's webhook (null) may settle any booking; a person must have a
    // part in it first (api#899).
    if (requesterId !== null) forParty(booking, requesterId);
    if (requesterId !== null && booking.userId !== requesterId)
      throw new Error("Unauthorized");
    // Charged for a cancelled booking: all of it goes back (api#964).
    if (booking.status === ItemBookingStatus.cancelled) {
      const late = await LatePaymentSvc.giveBackItem(
        "service",
        id,
        transactionId,
      );
      if (late === "refunded") throw paidTooLate();
      throw new AppError("Booking is cancelled", 409);
    }
    // The success page confirms again each time it opens.
    const sameConfirmed = (b: typeof booking) =>
      b.paymentStatus === "paid" && b.paymentTransactionId === transactionId;
    if (sameConfirmed(booking)) return booking;
    if (booking.paymentStatus === "paid") {
      await LatePaymentSvc.refuseSecondItemPayment(
        "service",
        id,
        transactionId,
      );
    }

    await verifyItemPayment(booking, transactionId, booking.service);

    // Recorded first: the money was taken whatever happens to the booking.
    await prisma.payment.upsert({
      where: { providerReference: transactionId },
      create: {
        serviceBookingId: id,
        amount: booking.totalAmount,
        method,
        providerReference: transactionId,
        status: "paid",
        paidAt: new Date(),
      },
      update: {
        serviceBookingId: id,
        amount: booking.totalAmount,
        method,
        status: "paid",
        paidAt: new Date(),
      },
    });

    const confirmed = await ServiceBookingRepo.confirmPayment(
      id,
      transactionId,
      method,
    );
    if (!confirmed) {
      const now = await this.getById(id);
      if (sameConfirmed(now)) return now;
      // Paid by another payment at the same moment.
      await LatePaymentSvc.refuseSecondItemPayment(
        "service",
        id,
        transactionId,
      );
      // Cancelled since it was looked at above.
      const late = await LatePaymentSvc.giveBackItem(
        "service",
        id,
        transactionId,
      );
      if (late === "refunded") throw paidTooLate();
      console.error(
        "[PAYMENT-ATTENTION] Service booking paid but not confirmed",
        {
          bookingId: id,
          transactionId,
          status: now.status,
        },
      );
      throw new AppError("This booking is already paid or closed", 409);
    }

    if (booking.voucherId && booking.discountAmount.toNumber() > 0) {
      await prisma.voucherRedemption
        .create({
          data: {
            voucherId: booking.voucherId,
            userId: booking.userId,
            serviceBookingId: id,
            discountAmount: booking.discountAmount,
          },
        })
        .catch((e) =>
          console.error(`Failed to record voucher redemption for ${id}`, e),
        );
    }

    announceBookingChanged(booking.userId, booking.service?.ownerId);
    noticeItemBookingPaid("service", {
      id,
      ownerId: booking.service?.ownerId,
      name: booking.service?.name,
    });

    // Fire-and-forget, mirroring BookingSvc.confirmBookingPayment — a failed
    // send must never fail a payment confirmation that already succeeded.
    const userEmail = booking.user?.email;
    if (userEmail) {
      sendBookingConfirmationEmail({
        to: userEmail,
        eventName: booking.service?.name ?? "Your Service Booking",
        bookingId: id,
        startDate: booking.scheduledDate.toISOString(),
        totalPaid: formatCurrency(booking.totalAmount.toNumber()),
      }).catch((e) =>
        console.error(`Failed to send confirmation email for ${id}`, e),
      );
    }

    return confirmed;
  }

  /**
   * The owner starts or completes a booking; the person who booked may start
   * it. Completing releases the owner's payout, so it needs a paid booking
   * (utils/booking-status.ts). Cancelling is `cancelWithRefund` or
   * `providerCancel`.
   */
  static async updateStatus(id: string, status: string, requesterId: string) {
    const booking = forParty(
      await ServiceBookingRepo.findById(id),
      requesterId,
    );

    const isOwner = booking.service?.owner?.id === requesterId;
    const isBooker = booking.userId === requesterId;
    const allowed =
      isOwner || (isBooker && status !== ItemBookingStatus.completed);
    if (!allowed) throw new AppError("Unauthorized", 403);

    // api#984: a gear or service booking stays open until its providers may
    // be paid, so the owner can't complete it before that.
    const completing = status === ItemBookingStatus.completed;
    const from = statusesBefore(status);
    if (!(from as readonly string[]).includes(booking.status)) {
      throw cannotChangeTo(status);
    }
    const updated = completing
      ? await ServiceBookingRepo.completeDue(id)
      : await ServiceBookingRepo.updateStatus(
          id,
          status as ItemBookingStatus,
          from,
          isBooker,
        );
    if (!updated) {
      throw completing
        ? new AppError(ITEM_COMPLETE_TOO_EARLY_MESSAGE, 409)
        : cannotChangeTo(status);
    }

    if (completing) await this.afterCompleted(updated);

    announceBookingChanged(booking.userId, booking.service?.ownerId);
    return updated;
  }

  /**
   * Cancels service bookings nobody paid for in time, so their dates are free
   * again: the same limit as an event or venue booking. A payment that still
   * arrives is given back in full (`confirmPayment`). Returns how many.
   */
  static async lapseUnpaid(now: Date, take: number): Promise<number> {
    const startedBefore = new Date(now.getTime() - PENDING_PAYMENT_TTL_MS);
    let lapsed = 0;
    for (const b of await ServiceBookingRepo.findUnpaid(
      startedBefore,
      now,
      take,
    )) {
      if (!(await ServiceBookingRepo.cancelUnpaid(b.id, startedBefore, now)))
        continue;
      lapsed++;
      await voidOpenChanges("service", b.id);
      announceBookingChanged(b.userId, b.service.ownerId);
      noticeItemBookingLapsed("service", {
        id: b.id,
        userId: b.userId,
        name: b.service.name,
      });
    }
    return lapsed;
  }

  /**
   * The completion sweep (api#984): completes the service bookings whose
   * protection period is over, and starts their payouts. Each completes in one
   * guarded write, so one that was disputed, extended or completed meanwhile is
   * left alone. `ids` limits it to those. Returns how many it completed.
   */
  static async completeOver(
    now = new Date(),
    limit = 50,
    from?: Date,
    ids?: string[],
  ) {
    const due = await ServiceBookingRepo.findDueToComplete(
      now,
      limit,
      from,
      ids,
    );
    let completed = 0;
    for (const { id } of due) {
      const done = await ServiceBookingRepo.completeDue(id, now);
      if (!done) continue;
      await this.afterCompleted(done);
      announceBookingChanged(done.userId, done.service?.ownerId);
      completed++;
    }
    return completed;
  }

  /** What follows a completed service booking: its payouts, then badges. */
  private static async afterCompleted(booking: {
    id: string;
    serviceId: string;
    service: { ownerId: string } | null;
  }) {
    try {
      await PayoutSvc.createPayoutsForServiceBooking(booking.id);
    } catch (err) {
      // The payout sweep finds it by `payoutsDueAt` (api#954).
      console.error(`Payout failed for service booking ${booking.id}`, err);
    }
    const ownerId = booking.service?.ownerId;
    import("../users/specialization.service")
      .then(({ default: SpecializationSvc }) => {
        if (ownerId)
          return SpecializationSvc.checkProviderService(
            booking.serviceId,
            ownerId,
          );
      })
      .catch(() => {});
  }

  /** What cancelling would refund, for the person who booked it (api#839). */
  static async previewCancel(id: string, requesterId: string) {
    const booking = await ServiceBookingRepo.findById(id);
    if (!booking || booking.userId !== requesterId) {
      throw notFound("Service booking");
    }
    return RefundSvc.itemCancelPreview("service", {
      id,
      status: booking.status,
      startAt: booking.scheduledDate,
      endAt: booking.endDate ?? booking.scheduledDate,
      totalAmount: booking.totalAmount,
      paymentStatus: booking.paymentStatus,
      paymentTransactionId: booking.paymentTransactionId,
      policy: agreedPolicy(
        booking.cancellationPolicySnapshot,
        booking.service?.cancellationPolicy ?? null,
      ),
    });
  }

  /**
   * The citizen cancels their own booking — see AssetBookingSvc.
   * cancelWithRefund's comment for the full rationale; this mirrors it
   * exactly, keyed off `scheduledDate` instead of `startDate`.
   */
  static async cancelWithRefund(id: string, requesterId: string) {
    const booking = forParty(
      await ServiceBookingRepo.findById(id),
      requesterId,
    );
    if (booking.userId !== requesterId) {
      throw new Error("Only the person who booked this can cancel it");
    }
    if (["completed", "cancelled", "disputed"].includes(booking.status)) {
      throw new Error("Booking cannot be cancelled at this stage");
    }
    if (itemBookingIsOver(booking.endDate ?? booking.scheduledDate)) {
      throw new Error(ITEM_OVER_CANCEL_MESSAGE);
    }

    // The cancellation wins before any money moves, so a second one, or a
    // completion at the same moment, can't also refund or pay out. Priced from
    // the booking as it was cancelled: a change may have just been applied.
    const done = await cancelItemBooking(
      "service",
      (tx) => ServiceBookingRepo.cancel(id, tx),
      async (b, tx) => {
        const { refundAmount, reason } = await RefundSvc.itemCancelRefund(
          "service",
          {
            id,
            startAt: b.scheduledDate,
            totalAmount: b.totalAmount,
            policy: agreedPolicy(
              b.cancellationPolicySnapshot,
              booking.service?.cancellationPolicy ?? null,
            ),
          },
          tx,
        );
        return { amount: refundAmount, reason };
      },
    );
    if (!done) {
      throw new Error("Booking cannot be cancelled at this stage");
    }
    const { booking: cancelled, refund } = done;
    await voidOpenChanges("service", id);

    PromotionSvc.releaseRedemption({ serviceBookingId: id }).catch((e) =>
      console.error(`Failed to release voucher redemption for ${id}`, e),
    );
    announceBookingChanged(booking.userId, booking.service?.ownerId);

    if (refund && refund.status !== RefundStatus.failed) {
      NotificationService.create({
        userId: booking.userId,
        type: "booking_cancelled",
        title: "Booking cancelled",
        message:
          refund.amount.toNumber() > 0
            ? `${booking.service?.name ?? "Your booking"} was cancelled. A refund of ${refund.amount.toString()} is on its way.`
            : `${booking.service?.name ?? "Your booking"} was cancelled. No refund applies under the cancellation policy.`,
        metadata: { link: `/booking/fulfillment/service/${id}` },
      }).catch((e) =>
        console.error("Failed to create cancellation notification", e),
      );
    }

    return { booking: cancelled, refund };
  }

  static async confirmArrival(id: string, requesterId: string) {
    const booking = forParty(
      await ServiceBookingRepo.findById(id),
      requesterId,
    );
    if (booking.userId !== requesterId)
      throw new Error("Only the client can confirm arrival");
    const confirmed = await ServiceBookingRepo.confirmArrival(id);
    if (!confirmed) {
      throw new Error("Booking cannot be confirmed at this stage");
    }
    announceBookingChanged(booking.userId, booking.service?.ownerId);
    return confirmed;
  }

  static async dispute(id: string, requesterId: string, reason?: string) {
    const booking = forParty(
      await ServiceBookingRepo.findById(id),
      requesterId,
    );
    if (booking.userId !== requesterId)
      throw new Error("Only the client can report a dispute");
    if (["completed", "cancelled", "disputed"].includes(booking.status))
      throw new Error("Booking cannot be disputed at this stage");
    const disputed = await ServiceBookingRepo.dispute(id, reason);
    if (!disputed) throw new Error("Booking cannot be disputed at this stage");
    announceBookingChanged(booking.userId, booking.service?.ownerId);
    // This is the only way a row reaches /admin/service-bookings/disputes.
    announceToAdmins("disputes");
    noticeItemBookingDisputed(
      "service",
      { id, ownerId: booking.service?.ownerId, name: booking.service?.name },
      reason,
    );
    return disputed;
  }

  /**
   * Refunds everything that was paid, through Stripe, and records it. Used when
   * the customer is not at fault: the provider cancelled, or an admin ruled for
   * the customer on a dispute. A refund Stripe can't make right now is sent again
   * later (refund-outbox.ts) rather than thrown.
   */
  static async refundInFull(
    booking: Pick<
      ServiceBooking,
      "id" | "paymentStatus" | "paymentTransactionId" | "totalAmount"
    >,
    reason: string,
  ) {
    if (booking.paymentStatus === "paid") {
      await refundItemBooking("service", booking, {
        amount: booking.totalAmount,
        reason,
      });
    }
  }

  /** Mirrors AssetBookingSvc.providerCancel exactly — see its comment. */
  static async providerCancel(id: string, providerId: string, reason: string) {
    const booking = forParty(await ServiceBookingRepo.findById(id), providerId);
    if (booking.service?.ownerId !== providerId)
      throw new Error("Only the owner can cancel this booking");
    if (["completed", "cancelled", "disputed"].includes(booking.status))
      throw new Error("Booking cannot be cancelled at this stage");

    // Won before any money moves; see cancelWithRefund.
    const done = await cancelItemBooking(
      "service",
      (tx) => ServiceBookingRepo.providerCancel(id, reason, tx),
      async (b) => ({
        amount: b.totalAmount,
        reason: `Provider cancelled: ${reason}`,
      }),
    );
    if (!done) {
      throw new Error("Booking cannot be cancelled at this stage");
    }
    const { booking: cancelled } = done;
    await voidOpenChanges("service", id);

    PromotionSvc.releaseRedemption({ serviceBookingId: id }).catch((e) =>
      console.error(`Failed to release voucher redemption for ${id}`, e),
    );
    announceBookingChanged(booking.userId, booking.service?.ownerId);
    announceToAdmins("bookings");

    NotificationService.create({
      userId: booking.userId,
      type: "booking_cancelled_by_provider",
      title: "Your booking was cancelled by the provider",
      message: `${booking.service?.name ?? "Your booking"} was cancelled by the provider: ${reason}. You've been refunded in full.`,
      metadata: { link: `/booking/fulfillment/service/${id}` },
    }).catch((e) =>
      console.error("Failed to create cancellation notification", e),
    );

    return cancelled;
  }
}
