import Stripe from "stripe";
import {
  agreedPolicy,
  itemPolicySnapshot,
} from "../cancellation-policy/agreed-policy";
import ServiceBookingRepo from "./service-booking.repository";
import { prisma } from "../../utils/prisma";
import {
  ServiceBooking,
  BillingRate,
  ItemBookingStatus,
  RefundStatus,
} from "@prisma/client";
import {
  calculateItemsTotal,
  formatCurrency,
  toStripeCents,
} from "../../utils/pricing";
import { PLATFORM_FEE_PERCENT, STRIPE_SECRET_KEY } from "../../config";
import PayoutSvc from "../payout/payout.service";
import NotificationService from "../notifications/user-notification.service";
import PricingSvc from "../pricing/pricing.service";
import PromotionSvc from "../promotion/promotion.service";
import RefundSvc from "../refund/refund.service";
import { verifyItemPayment } from "../payment/item-payment";
import { AppError, notFound } from "../../utils/errors";
import { cannotChangeTo, statusesBefore } from "../../utils/booking-status";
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

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

/** Mirrors `announceBookingChanged` in asset-booking.service.ts. */
function announceBookingChanged(
  bookerId: string | null | undefined,
  ownerId: string | null | undefined,
) {
  announceToUser(bookerId, "bookings");
  if (ownerId && ownerId !== bookerId) announceToUser(ownerId, "bookings");
  announceToAdmins("bookings");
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
    const today = now.toISOString().slice(0, 10);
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
    startDate: Date,
    endDate: Date,
    userId: string,
    voucherCode?: string,
  ) {
    const itemsTotal = calculateItemsTotal({
      price: service.price.toNumber(),
      quantity: 1,
      startDate,
      endDate,
      billingRate: service.billingRate,
    });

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
    };
  }

  /** Live price preview for the checkout screen — computes but never persists. */
  static async previewPrice(data: {
    serviceId: string;
    userId: string;
    scheduledDate: string;
    endDate?: string;
    voucherCode?: string;
  }) {
    const service = await this.findBookableService(data.serviceId);

    const scheduledDate = new Date(data.scheduledDate);
    const endDate = data.endDate ? new Date(data.endDate) : scheduledDate;

    return this.priceServiceBooking(
      service,
      scheduledDate,
      endDate,
      data.userId,
      data.voucherCode,
    );
  }

  // NOTE: totalAmount is never accepted from the client — always computed
  // server-side from the service's own price/billingRate. See
  // docs/adr/0001-host-markup-and-server-computed-event-total.md
  static async create(data: {
    serviceId: string;
    userId: string;
    scheduledDate: string;
    endDate?: string;
    guestCount?: number;
    location: string;
    notes?: string;
    voucherCode?: string;
  }) {
    await this.requireVerifiedIdentity(data.userId);

    const service = await this.findBookableService(data.serviceId);

    const scheduledDate = new Date(data.scheduledDate);
    const endDate = data.endDate ? new Date(data.endDate) : scheduledDate;

    const pricing = await this.priceServiceBooking(
      service,
      scheduledDate,
      endDate,
      data.userId,
      data.voucherCode,
    );

    const booking = await prisma.$transaction(async (tx) => {
      await AvailabilitySvc.reserve(tx, [
        {
          kind: "service",
          itemId: data.serviceId,
          dateRange: { start: scheduledDate, end: endDate },
          location: data.location,
        },
      ]);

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
          endDate: data.endDate ? endDate : undefined,
          guestCount: data.guestCount,
          location: data.location,
          notes: data.notes,
          totalAmount: pricing.totalAmount,
          platformFeeAmount: pricing.platformFeeAmount,
          discountAmount: pricing.discountAmount,
          voucherId: pricing.voucherId,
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
    if (requesterId !== null && booking.userId !== requesterId)
      throw new Error("Unauthorized");
    // Charged for a cancelled booking: a person decides (refund or
    // reinstate), as for an event booking's.
    if (booking.status === ItemBookingStatus.cancelled)
      throw new AppError("Booking is cancelled", 409);
    // The success page confirms again each time it opens.
    const sameConfirmed = (b: typeof booking) =>
      b.paymentStatus === "paid" && b.paymentTransactionId === transactionId;
    if (sameConfirmed(booking)) return booking;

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
    const booking = await ServiceBookingRepo.findById(id);
    if (!booking) throw new Error("Service booking not found");

    const isOwner = booking.service?.owner?.id === requesterId;
    const isBooker = booking.userId === requesterId;
    const allowed =
      isOwner || (isBooker && status !== ItemBookingStatus.completed);
    if (!allowed) throw new AppError("Unauthorized", 403);

    const updated = await ServiceBookingRepo.updateStatus(
      id,
      status as ItemBookingStatus,
      statusesBefore(status),
    );
    if (!updated) throw cannotChangeTo(status);

    if (status === ItemBookingStatus.completed) {
      try {
        await PayoutSvc.createPayoutsForServiceBooking(id);
      } catch (err) {
        console.error(`Payout failed for service booking ${id}`, err);
      }
      import("../users/specialization.service")
        .then(({ default: SpecializationSvc }) => {
          const serviceId = booking.service?.id ?? booking.serviceId;
          const ownerId =
            booking.service?.ownerId ?? booking.service?.owner?.id;
          if (serviceId && ownerId)
            return SpecializationSvc.checkProviderService(serviceId, ownerId);
        })
        .catch(() => {});
    }

    announceBookingChanged(booking.userId, booking.service?.ownerId);
    return updated;
  }

  /** What cancelling would refund, for the person who booked it (api#839). */
  static async previewCancel(id: string, requesterId: string) {
    const booking = await ServiceBookingRepo.findById(id);
    if (!booking || booking.userId !== requesterId) {
      throw notFound("Service booking");
    }
    return RefundSvc.itemCancelPreview({
      status: booking.status,
      startAt: booking.scheduledDate,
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
    const booking = await ServiceBookingRepo.findById(id);
    if (!booking) throw new Error("Service booking not found");
    if (booking.userId !== requesterId) {
      throw new Error("Only the person who booked this can cancel it");
    }
    if (["completed", "cancelled", "disputed"].includes(booking.status)) {
      throw new Error("Booking cannot be cancelled at this stage");
    }

    // The cancellation wins before any money moves, so a second one, or a
    // completion at the same moment, can't also refund or pay out.
    const cancelled = await ServiceBookingRepo.cancel(id);
    if (!cancelled) {
      throw new Error("Booking cannot be cancelled at this stage");
    }

    const {
      refundPercent,
      reason: policyReason,
      paidAmount,
      refundAmount: estimatedRefund,
    } = RefundSvc.itemCancelRefund({
      startAt: booking.scheduledDate,
      totalAmount: booking.totalAmount,
      paymentStatus: cancelled.paymentStatus,
      paymentTransactionId: cancelled.paymentTransactionId,
      policy: agreedPolicy(
        booking.cancellationPolicySnapshot,
        booking.service?.cancellationPolicy ?? null,
      ),
    });

    let refund = null;
    if (paidAmount && cancelled.paymentTransactionId) {
      if (refundPercent <= 0) {
        refund = await prisma.refund.create({
          data: {
            serviceBookingId: id,
            amount: 0,
            providerReference: null,
            status: RefundStatus.succeeded,
            reason: policyReason,
          },
        });
      } else {
        try {
          const sr = await stripe.refunds.create({
            payment_intent: cancelled.paymentTransactionId,
            amount: toStripeCents(estimatedRefund.toNumber()),
          });
          refund = await prisma.refund.create({
            data: {
              serviceBookingId: id,
              amount: estimatedRefund,
              providerReference: sr.id,
              status:
                sr.status === "succeeded"
                  ? RefundStatus.succeeded
                  : sr.status === "failed"
                    ? RefundStatus.failed
                    : RefundStatus.pending,
              reason: policyReason,
            },
          });
        } catch (e: unknown) {
          const err = e as Error;
          console.error(`Citizen-cancel refund failed for ${id}`, err);
          refund = await prisma.refund.create({
            data: {
              serviceBookingId: id,
              amount: estimatedRefund,
              providerReference: null,
              status: RefundStatus.failed,
              reason: `Refund attempt failed: ${err.message}`,
            },
          });
        }
      }
    }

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
    const booking = await ServiceBookingRepo.findById(id);
    if (!booking) throw new Error("Service booking not found");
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
    const booking = await ServiceBookingRepo.findById(id);
    if (!booking) throw new Error("Service booking not found");
    if (booking.userId !== requesterId)
      throw new Error("Only the client can report a dispute");
    if (["completed", "cancelled", "disputed"].includes(booking.status))
      throw new Error("Booking cannot be disputed at this stage");
    const disputed = await ServiceBookingRepo.dispute(id, reason);
    if (!disputed) throw new Error("Booking cannot be disputed at this stage");
    announceBookingChanged(booking.userId, booking.service?.ownerId);
    // This is the only way a row reaches /admin/service-bookings/disputes.
    announceToAdmins("disputes");
    return disputed;
  }

  /**
   * Refunds everything that was paid, through Stripe, and records it. Used when
   * the customer is not at fault: the provider cancelled, or an admin ruled for
   * the customer on a dispute. A Stripe failure is recorded as a failed refund
   * for the admin refunds queue rather than thrown.
   */
  static async refundInFull(
    booking: Pick<
      ServiceBooking,
      "id" | "paymentStatus" | "paymentTransactionId" | "totalAmount"
    >,
    reason: string,
  ) {
    if (
      booking.paymentStatus === "paid" &&
      booking.paymentTransactionId?.startsWith("pi_")
    ) {
      try {
        const sr = await stripe.refunds.create({
          payment_intent: booking.paymentTransactionId,
          amount: toStripeCents(booking.totalAmount.toNumber()),
        });
        await prisma.refund.create({
          data: {
            serviceBookingId: booking.id,
            amount: booking.totalAmount,
            providerReference: sr.id,
            status:
              sr.status === "succeeded"
                ? RefundStatus.succeeded
                : RefundStatus.pending,
            reason,
          },
        });
      } catch (e: unknown) {
        const err = e as Error;
        console.error(`Full refund failed for ${booking.id}`, err);
        await prisma.refund.create({
          data: {
            serviceBookingId: booking.id,
            amount: booking.totalAmount,
            providerReference: null,
            status: RefundStatus.failed,
            reason,
          },
        });
      }
    }
  }

  /** Mirrors AssetBookingSvc.providerCancel exactly — see its comment. */
  static async providerCancel(id: string, providerId: string, reason: string) {
    const booking = await ServiceBookingRepo.findById(id);
    if (!booking) throw new Error("Service booking not found");
    if (booking.service?.ownerId !== providerId)
      throw new Error("Only the owner can cancel this booking");
    if (["completed", "cancelled", "disputed"].includes(booking.status))
      throw new Error("Booking cannot be cancelled at this stage");

    // Won before any money moves; see cancelWithRefund.
    const cancelled = await ServiceBookingRepo.providerCancel(id, reason);
    if (!cancelled) {
      throw new Error("Booking cannot be cancelled at this stage");
    }
    await this.refundInFull(cancelled, `Provider cancelled: ${reason}`);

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
