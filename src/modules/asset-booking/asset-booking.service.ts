import LatePaymentSvc, { paidTooLate } from "../refund/late-payment.service";
import {
  agreedPolicy,
  itemPolicySnapshot,
} from "../cancellation-policy/agreed-policy";
import AssetBookingRepo from "./asset-booking.repository";
import { prisma } from "../../utils/prisma";
import {
  AssetBooking,
  AssetStatus,
  BillingRate,
  ItemBookingStatus,
  RefundStatus,
} from "@prisma/client";
import {
  billedQuantity,
  calculateBillingPeriods,
  calculateItemsTotal,
  formatCurrency,
} from "../../utils/pricing";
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
import { assertQuotedTotal, itemPriceQuote } from "../pricing/price-quote";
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
  announceToAdmins,
  announceToUser,
} from "../../infrastructure/socket/invalidate";

/**
 * Both sides of an asset booking are looking at it: the person who booked, and
 * the owner whose gear it is. Announcing from the service rather than the
 * controller covers every caller - `cancel` reaches `updateStatus` without
 * passing through a controller of its own - and costs nothing, because every
 * handler here has already loaded the booking and its asset to authorise the
 * request.
 */
function announceBookingChanged(
  bookerId: string | null | undefined,
  ownerId: string | null | undefined,
) {
  announceToUser(bookerId, "bookings");
  if (ownerId && ownerId !== bookerId) announceToUser(ownerId, "bookings");
  // The admin Bookings tab lists all three booking kinds. `bookings` rather
  // than `admin:pending`: both invalidate ["admin-data"], but only one of them
  // says what actually happened.
  announceToAdmins("bookings");
}

/**
 * Only gear its owner offers right now can be booked or priced — `deletedAt`
 * alone let a draft, archived or rejected asset be booked by id. `reserved`
 * stays bookable, as it is for package applications.
 */
function assertAssetBookable(status: AssetStatus) {
  if (status !== AssetStatus.available && status !== AssetStatus.reserved)
    throw new AppError(
      "This item isn't currently offered",
      409,
      "LISTING_UNAVAILABLE",
    );
}

/**
 * The booking, for someone who has a part in it: the person who booked or the
 * asset's owner. Anyone else gets the same error as a missing booking, as
 * GET /:id answers, so these routes can't confirm that an id exists
 * (api#899). Each method still checks which of the two may act.
 */
function forParty<
  T extends {
    userId: string;
    asset?: { ownerId?: string | null; owner?: { id: string } | null } | null;
  },
>(booking: T | null, userId: string): T {
  const ownerId = booking?.asset?.ownerId ?? booking?.asset?.owner?.id;
  if (!booking || (booking.userId !== userId && ownerId !== userId)) {
    throw new Error("Asset booking not found");
  }
  return booking;
}

export default class AssetBookingSvc {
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

  static async getAvailability(assetId: string) {
    const asset = await prisma.asset.findUnique({ where: { id: assetId } });
    if (!asset) throw new Error("Asset not found");
    return AssetBookingRepo.getBookedRanges(assetId);
  }

  /**
   * Shared by `create` and `previewPrice` so the checkout screen's live
   * total (before the booking exists) can never drift from what actually
   * gets charged. Voucher discount applies to the pre-fee subtotal, same
   * order as `PricingSvc.calculatePrice` uses for the Central Payment flow —
   * this doesn't call that function directly since the platform-fee model
   * here (`PLATFORM_FEE_PERCENT` + the `lower_fees` perk) is a separate,
   * older system from `PlatformFeeConfig`/`resolvePricingRule`.
   */
  private static async priceAssetBooking(
    asset: {
      id: string;
      price: { toNumber(): number };
      billingRate: BillingRate;
      ownerId: string;
      category: string;
    },
    quantity: number,
    startDate: Date,
    endDate: Date,
    userId: string,
    voucherCode?: string,
  ) {
    const itemsTotal = calculateItemsTotal({
      price: asset.price.toNumber(),
      quantity,
      startDate,
      endDate,
      billingRate: asset.billingRate,
    });

    let discountAmount = 0;
    let voucherId: string | null = null;
    let voucherCodeResolved: string | null = null;
    const voucherContext = {
      transactionType: "asset",
      category: asset.category,
      userId,
      assetId: asset.id,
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
      asset.ownerId,
      "lower_fees",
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
    assetId: string;
    userId: string;
    startDate: string;
    endDate: string;
    quantity: number;
    voucherCode?: string;
  }) {
    const asset = await prisma.asset.findUnique({
      where: { id: data.assetId },
    });
    if (!asset || asset.deletedAt)
      throw new Error("Asset not found or unavailable");
    assertAssetBookable(asset.status);
    if (data.quantity > asset.quantity) {
      throw new Error(`Only ${asset.quantity} unit(s) available`);
    }

    const startDate = new Date(data.startDate);
    const endDate = new Date(data.endDate);
    const pricing = await this.priceAssetBooking(
      asset,
      data.quantity,
      startDate,
      endDate,
      data.userId,
      data.voucherCode,
    );
    return itemPriceQuote(asset, pricing, startDate, endDate, data.quantity);
  }

  // NOTE: totalAmount is never accepted from the client — always computed
  // server-side from the asset's own price/billingRate. See
  // docs/adr/0001-host-markup-and-server-computed-event-total.md
  static async create(data: {
    assetId: string;
    userId: string;
    startDate: string;
    endDate: string;
    quantity: number;
    fulfillmentType: string;
    deliveryAddress?: string;
    notes?: string;
    voucherCode?: string;
    /** The total the person was shown; refused when it is no longer right. */
    quotedTotal?: number;
  }) {
    await this.requireVerifiedIdentity(data.userId);

    const asset = await prisma.asset.findUnique({
      where: { id: data.assetId },
    });
    if (!asset || asset.deletedAt)
      throw new Error("Asset not found or unavailable");
    assertAssetBookable(asset.status);

    if (data.quantity > asset.quantity) {
      throw new Error(`Only ${asset.quantity} unit(s) available`);
    }

    const startDate = new Date(data.startDate);
    const endDate = new Date(data.endDate);

    const pricing = await this.priceAssetBooking(
      asset,
      data.quantity,
      startDate,
      endDate,
      data.userId,
      data.voucherCode,
    );
    assertQuotedTotal(data.quotedTotal, () =>
      itemPriceQuote(asset, pricing, startDate, endDate, data.quantity),
    );

    // The lock-then-check-then-insert sequence must be one transaction: see
    // AvailabilitySvc's doc comment. The quantity>asset.quantity check above
    // is only a fast, non-authoritative pre-check (an obviously-invalid
    // request); this is the real, concurrency-safe availability guarantee.
    const booking = await prisma.$transaction(async (tx) => {
      await AvailabilitySvc.reserve(tx, [
        {
          kind: "asset",
          itemId: data.assetId,
          dateRange: { start: startDate, end: endDate },
          quantity: data.quantity,
        },
      ]);

      return AssetBookingRepo.create(
        {
          assetId: data.assetId,
          // api#710: the policy the customer agrees to now stays with the booking.
          cancellationPolicySnapshot: await itemPolicySnapshot(
            "asset",
            data.assetId,
            tx,
          ),
          userId: data.userId,
          startDate,
          endDate,
          quantity: data.quantity,
          fulfillmentType: data.fulfillmentType,
          deliveryAddress: data.deliveryAddress,
          notes: data.notes,
          totalAmount: pricing.totalAmount,
          platformFeeAmount: pricing.platformFeeAmount,
          discountAmount: pricing.discountAmount,
          voucherId: pricing.voucherId,
          priceLines: originalPriceLines({
            ...pricing,
            unitPrice: asset.price,
            billingRate: asset.billingRate,
            units:
              billedQuantity(asset.billingRate, data.quantity) *
              calculateBillingPeriods(startDate, endDate, asset.billingRate),
          }),
        },
        tx,
      );
    });

    announceBookingChanged(data.userId, asset.ownerId);
    return booking;
  }

  static async getAll(filters?: {
    userId?: string;
    ownerId?: string;
    participantId?: string;
    status?: string;
  }) {
    return AssetBookingRepo.findAll({
      userId: filters?.userId,
      ownerId: filters?.ownerId,
      participantId: filters?.participantId,
      status: filters?.status as ItemBookingStatus | undefined,
    });
  }

  static async getById(id: string) {
    const booking = await AssetBookingRepo.findById(id);
    if (!booking) throw new Error("Asset booking not found");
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
    const booking = await AssetBookingRepo.findById(id);
    if (!booking) throw new Error("Asset booking not found");
    // Stripe's webhook (null) may settle any booking; a person must have a
    // part in it first (api#899).
    if (requesterId !== null) forParty(booking, requesterId);
    if (requesterId !== null && booking.userId !== requesterId)
      throw new Error("Unauthorized");
    // Charged for a cancelled booking: all of it goes back (api#964).
    if (booking.status === ItemBookingStatus.cancelled) {
      const late = await LatePaymentSvc.giveBackItem(
        "asset",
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
      await LatePaymentSvc.refuseSecondItemPayment("asset", id, transactionId);
    }

    await verifyItemPayment(booking, transactionId, booking.asset);

    // Recorded first: the money was taken whatever happens to the booking.
    await prisma.payment.upsert({
      where: { providerReference: transactionId },
      create: {
        assetBookingId: id,
        amount: booking.totalAmount,
        method,
        providerReference: transactionId,
        status: "paid",
        paidAt: new Date(),
      },
      update: {
        assetBookingId: id,
        amount: booking.totalAmount,
        method,
        status: "paid",
        paidAt: new Date(),
      },
    });

    const confirmed = await AssetBookingRepo.confirmPayment(
      id,
      transactionId,
      method,
    );
    if (!confirmed) {
      const now = await this.getById(id);
      if (sameConfirmed(now)) return now;
      // Paid by another payment at the same moment.
      await LatePaymentSvc.refuseSecondItemPayment("asset", id, transactionId);
      // Cancelled since it was looked at above.
      const late = await LatePaymentSvc.giveBackItem(
        "asset",
        id,
        transactionId,
      );
      if (late === "refunded") throw paidTooLate();
      console.error(
        "[PAYMENT-ATTENTION] Asset booking paid but not confirmed",
        {
          bookingId: id,
          transactionId,
          status: now.status,
        },
      );
      throw new AppError("This booking is already paid or closed", 409);
    }

    // Redemption is only counted once payment actually confirms — mirrors
    // webhook.service.ts's paid-invoice redemption, so an abandoned checkout
    // never counts against the voucher's usage limits.
    if (booking.voucherId && booking.discountAmount.toNumber() > 0) {
      await prisma.voucherRedemption
        .create({
          data: {
            voucherId: booking.voucherId,
            userId: booking.userId,
            assetBookingId: id,
            discountAmount: booking.discountAmount,
          },
        })
        .catch((e) =>
          console.error(`Failed to record voucher redemption for ${id}`, e),
        );
    }

    announceBookingChanged(booking.userId, booking.asset?.ownerId);
    noticeItemBookingPaid("asset", {
      id,
      ownerId: booking.asset?.ownerId,
      name: booking.asset?.name,
    });

    // Fire-and-forget, mirroring BookingSvc.confirmBookingPayment — a failed
    // send must never fail a payment confirmation that already succeeded.
    const userEmail = booking.user?.email;
    if (userEmail) {
      sendBookingConfirmationEmail({
        to: userEmail,
        eventName: `${booking.asset?.name ?? "Equipment"} Rental`,
        bookingId: id,
        startDate: booking.startDate.toISOString(),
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
    const booking = forParty(await AssetBookingRepo.findById(id), requesterId);

    const isOwner = booking.asset?.owner?.id === requesterId;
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
      ? await AssetBookingRepo.completeDue(id)
      : await AssetBookingRepo.updateStatus(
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

    announceBookingChanged(booking.userId, booking.asset?.ownerId);
    return updated;
  }

  /**
   * Cancels gear bookings nobody paid for in time, so their dates are free
   * again: the same limit as an event or venue booking. A payment that still
   * arrives is given back in full (`confirmPayment`). Returns how many.
   */
  static async lapseUnpaid(now: Date, take: number): Promise<number> {
    const startedBefore = new Date(now.getTime() - PENDING_PAYMENT_TTL_MS);
    let lapsed = 0;
    for (const b of await AssetBookingRepo.findUnpaid(
      startedBefore,
      now,
      take,
    )) {
      if (!(await AssetBookingRepo.cancelUnpaid(b.id, startedBefore, now)))
        continue;
      lapsed++;
      await voidOpenChanges("asset", b.id);
      announceBookingChanged(b.userId, b.asset.ownerId);
      noticeItemBookingLapsed("asset", {
        id: b.id,
        userId: b.userId,
        name: b.asset.name,
      });
    }
    return lapsed;
  }

  /**
   * The completion sweep (api#984): completes the gear bookings whose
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
    const due = await AssetBookingRepo.findDueToComplete(now, limit, from, ids);
    let completed = 0;
    for (const { id } of due) {
      const done = await AssetBookingRepo.completeDue(id, now);
      if (!done) continue;
      await this.afterCompleted(done);
      announceBookingChanged(done.userId, done.asset?.ownerId);
      completed++;
    }
    return completed;
  }

  /** What follows a completed gear booking: its payouts, then badges. */
  private static async afterCompleted(booking: {
    id: string;
    assetId: string;
    asset: { ownerId: string } | null;
  }) {
    try {
      await PayoutSvc.createPayoutsForAssetBooking(booking.id);
    } catch (err) {
      // The payout sweep finds it by `payoutsDueAt` (api#954).
      console.error(`Payout failed for asset booking ${booking.id}`, err);
    }
    const ownerId = booking.asset?.ownerId;
    import("../users/specialization.service")
      .then(({ default: SpecializationSvc }) => {
        if (ownerId)
          return SpecializationSvc.checkProviderAsset(booking.assetId, ownerId);
      })
      .catch(() => {});
  }

  /** What cancelling would refund, for the person who booked it (api#839). */
  static async previewCancel(id: string, requesterId: string) {
    const booking = await AssetBookingRepo.findById(id);
    if (!booking || booking.userId !== requesterId) {
      throw notFound("Asset booking");
    }
    return RefundSvc.itemCancelPreview("asset", {
      id,
      status: booking.status,
      startAt: booking.startDate,
      endAt: booking.endDate,
      totalAmount: booking.totalAmount,
      paymentStatus: booking.paymentStatus,
      paymentTransactionId: booking.paymentTransactionId,
      policy: agreedPolicy(
        booking.cancellationPolicySnapshot,
        booking.asset?.cancellationPolicy ?? null,
      ),
    });
  }

  /**
   * The citizen cancels their own booking — unlike `providerCancel` below
   * (always 100%, since the provider caused it), the refund is prorated by
   * the asset's own cancellation policy against how far out the booking's
   * `startDate` is, same as `cancelWithRefunds` does for the venue/event
   * Booking flow. Previously this was `updateStatus(cancelled)` with no
   * refund at all — money was just kept with no `Refund` row, no audit
   * trail, nothing.
   */
  static async cancelWithRefund(id: string, requesterId: string) {
    const booking = forParty(await AssetBookingRepo.findById(id), requesterId);
    if (booking.userId !== requesterId) {
      throw new Error("Only the person who booked this can cancel it");
    }
    if (["completed", "cancelled", "disputed"].includes(booking.status)) {
      throw new Error("Booking cannot be cancelled at this stage");
    }
    if (itemBookingIsOver(booking.endDate)) {
      throw new Error(ITEM_OVER_CANCEL_MESSAGE);
    }

    // The cancellation wins before any money moves, so a second one, or a
    // completion at the same moment, can't also refund or pay out. Priced from
    // the booking as it was cancelled: a change may have just been applied.
    const done = await cancelItemBooking(
      "asset",
      (tx) => AssetBookingRepo.cancel(id, tx),
      async (b, tx) => {
        const { refundAmount, reason } = await RefundSvc.itemCancelRefund(
          "asset",
          {
            id,
            startAt: b.startDate,
            totalAmount: b.totalAmount,
            policy: agreedPolicy(
              b.cancellationPolicySnapshot,
              booking.asset?.cancellationPolicy ?? null,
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
    await voidOpenChanges("asset", id);

    PromotionSvc.releaseRedemption({ assetBookingId: id }).catch((e) =>
      console.error(`Failed to release voucher redemption for ${id}`, e),
    );
    announceBookingChanged(booking.userId, booking.asset?.ownerId);

    if (refund && refund.status !== RefundStatus.failed) {
      NotificationService.create({
        userId: booking.userId,
        type: "booking_cancelled",
        title: "Booking cancelled",
        message:
          refund.amount.toNumber() > 0
            ? `${booking.asset?.name ?? "Your booking"} was cancelled. A refund of ${refund.amount.toString()} is on its way.`
            : `${booking.asset?.name ?? "Your booking"} was cancelled. No refund applies under the cancellation policy.`,
        metadata: { link: `/booking/fulfillment/asset/${id}` },
      }).catch((e) =>
        console.error("Failed to create cancellation notification", e),
      );
    }

    return { booking: cancelled, refund };
  }

  static async confirmArrival(id: string, requesterId: string) {
    const booking = forParty(await AssetBookingRepo.findById(id), requesterId);
    if (booking.userId !== requesterId)
      throw new Error("Only the client can confirm arrival");
    const confirmed = await AssetBookingRepo.confirmArrival(id);
    if (!confirmed) {
      throw new Error("Booking cannot be confirmed at this stage");
    }
    announceBookingChanged(booking.userId, booking.asset?.ownerId);
    return confirmed;
  }

  static async dispute(id: string, requesterId: string, reason?: string) {
    const booking = forParty(await AssetBookingRepo.findById(id), requesterId);
    if (booking.userId !== requesterId)
      throw new Error("Only the client can report a dispute");
    if (["completed", "cancelled", "disputed"].includes(booking.status))
      throw new Error("Booking cannot be disputed at this stage");
    const disputed = await AssetBookingRepo.dispute(id, reason);
    if (!disputed) throw new Error("Booking cannot be disputed at this stage");
    announceBookingChanged(booking.userId, booking.asset?.ownerId);
    // This is the only way a row reaches /admin/asset-bookings/disputes.
    announceToAdmins("disputes");
    noticeItemBookingDisputed(
      "asset",
      { id, ownerId: booking.asset?.ownerId, name: booking.asset?.name },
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
      AssetBooking,
      "id" | "paymentStatus" | "paymentTransactionId" | "totalAmount"
    >,
    reason: string,
  ) {
    if (booking.paymentStatus === "paid") {
      await refundItemBooking("asset", booking, {
        amount: booking.totalAmount,
        reason,
      });
    }
  }

  /**
   * The owner cancels because they can't deliver (gear broke, double-booked,
   * etc.) — unlike `cancel()` above (either party, no refund logic at all
   * today), this always refunds 100% of whatever was paid. No cancellation-
   * policy tiers apply: the citizen didn't cause this, so they don't eat a
   * cancellation fee the way a citizen-initiated cancellation would on the
   * venue/event Booking flow (see booking.service.ts's cancelWithRefunds).
   */
  static async providerCancel(id: string, providerId: string, reason: string) {
    const booking = forParty(await AssetBookingRepo.findById(id), providerId);
    if (booking.asset?.ownerId !== providerId)
      throw new Error("Only the owner can cancel this booking");
    if (["completed", "cancelled", "disputed"].includes(booking.status))
      throw new Error("Booking cannot be cancelled at this stage");

    // Won before any money moves; see cancelWithRefund.
    const done = await cancelItemBooking(
      "asset",
      (tx) => AssetBookingRepo.providerCancel(id, reason, tx),
      async (b) => ({
        amount: b.totalAmount,
        reason: `Provider cancelled: ${reason}`,
      }),
    );
    if (!done) {
      throw new Error("Booking cannot be cancelled at this stage");
    }
    const { booking: cancelled } = done;
    await voidOpenChanges("asset", id);

    PromotionSvc.releaseRedemption({ assetBookingId: id }).catch((e) =>
      console.error(`Failed to release voucher redemption for ${id}`, e),
    );
    announceBookingChanged(booking.userId, booking.asset?.ownerId);
    announceToAdmins("bookings");

    NotificationService.create({
      userId: booking.userId,
      type: "booking_cancelled_by_provider",
      title: "Your booking was cancelled by the provider",
      message: `${booking.asset?.name ?? "Your booking"} was cancelled by the owner: ${reason}. You've been refunded in full.`,
      metadata: { link: `/booking/fulfillment/asset/${id}` },
    }).catch((e) =>
      console.error("Failed to create cancellation notification", e),
    );

    return cancelled;
  }
}
