import Stripe from "stripe";
import { prisma } from "../../utils/prisma";
import {
  BookingEditRequestStatus,
  Prisma,
  RefundStatus,
  PaymentStatus,
} from "@prisma/client";
import BookingEditRequestRepo from "./booking-edit-request.repository";
import AssetBookingRepo from "../asset-booking/asset-booking.repository";
import ServiceBookingRepo from "../service-booking/service-booking.repository";
import BookingRepo from "../booking/booking.repository";
import BookingVisibilityRepo from "../booking-visibility/booking-visibility.repository";
import PaymentRepo from "../payment/payment.repository";
import { calculateItemsTotal, toStripeCents } from "../../utils/pricing";
import PricingSvc from "../pricing/pricing.service";
import { PLATFORM_FEE_PERCENT, STRIPE_SECRET_KEY } from "../../config";
import NotificationService from "../notifications/user-notification.service";
import { tellGuestsNewDate } from "../booking/booking-guest-notice";
import { isOnList } from "../booking/attendee.where";
import {
  announceToAdmins,
  announceToUser,
} from "../../infrastructure/socket/invalidate";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

const EXPIRY_HOURS = 48;
const ACTIVE_STATUSES = ["pending", "confirmed", "active"];

// "booking" only ever targets a direct-venue Booking (BookingSvc.createBooking's
// `venueId && !eventId` path) — single provider, one venue, priced by the same
// rate-multiplier formula as `priceVenueBooking`. A template-based, multi-
// provider Event Booking has no per-booking price to reprice and stays out of
// scope, per docs/adr/0003-booking-edit-requests.md.
type BookingKind = "asset" | "service" | "booking";

interface CreateInput {
  bookingKind: BookingKind;
  bookingId: string;
  requestedById: string;
  proposedQuantity?: number;
  proposedGuestCount?: number;
  proposedStartDate?: string;
  proposedEndDate?: string;
  reason?: string;
}

export default class BookingEditRequestSvc {
  // Re-runs the exact same pricing formula AssetBookingSvc.create/
  // ServiceBookingSvc.create use, against the proposed quantity/dates, so the
  // repriced total is never trusted from the client and never drifts from how
  // the original booking was priced. Guest count on a ServiceBooking is
  // capacity only — quantity is always 1 there, per ServiceBookingSvc.create.
  private static async reprice(
    bookingKind: BookingKind,
    listingId: string,
    ownerId: string,
    quantity: number,
    startDate: Date,
    endDate: Date,
  ): Promise<number> {
    const { default: PassportSvc } =
      await import("../passport/passport.service");

    if (bookingKind === "asset") {
      const asset = await prisma.asset.findUnique({
        where: { id: listingId },
      });
      if (!asset) throw new Error("Asset not found");
      const itemsTotal = calculateItemsTotal({
        price: asset.price.toNumber(),
        quantity,
        startDate,
        endDate,
        billingRate: asset.billingRate,
      });
      const hasLowerFees = await PassportSvc.hasPerk(ownerId, "lower_fees");
      const pricingRule = await PricingSvc.resolvePricingRule({
        transactionType: "asset",
        assetId: listingId,
      });
      const feePercent = hasLowerFees
        ? 0
        : pricingRule?.percentage
          ? pricingRule.percentage.toNumber()
          : PLATFORM_FEE_PERCENT;
      const fixedFee = hasLowerFees
        ? 0
        : pricingRule?.fixedAmount
          ? pricingRule.fixedAmount.toNumber()
          : 0;
      return itemsTotal + itemsTotal * (feePercent / 100) + fixedFee;
    }

    const service = await prisma.service.findUnique({
      where: { id: listingId },
    });
    if (!service) throw new Error("Service not found");
    const itemsTotal = calculateItemsTotal({
      price: service.price.toNumber(),
      quantity: 1,
      startDate,
      endDate,
      billingRate: service.billingRate,
    });
    const hasLowerFees = await PassportSvc.hasPerk(
      ownerId,
      "service_lower_fees",
    );
    const pricingRule = await PricingSvc.resolvePricingRule({
      transactionType: "service",
      serviceId: listingId,
    });
    const feePercent = hasLowerFees
      ? 0
      : pricingRule?.percentage
        ? pricingRule.percentage.toNumber()
        : PLATFORM_FEE_PERCENT;
    const fixedFee = hasLowerFees
      ? 0
      : pricingRule?.fixedAmount
        ? pricingRule.fixedAmount.toNumber()
        : 0;
    return itemsTotal + itemsTotal * (feePercent / 100) + fixedFee;
  }

  // Mirrors BookingSvc.priceVenueBooking's rate-multiplier formula exactly,
  // minus the voucher lookup — same precedent as `reprice` above, which
  // ignores AssetBooking/ServiceBooking's original voucher too. Only a
  // direct-venue Booking ever calls this; a template-based Event Booking has
  // no per-booking price formula at all (see the `BookingKind` comment).
  private static async repriceVenue(
    venueId: string,
    startAt: Date,
    endAt: Date,
  ): Promise<number> {
    const venue = await prisma.venue.findUnique({ where: { id: venueId } });
    if (!venue) throw new Error("Venue not found");
    const days = Math.max(
      1,
      Math.ceil((endAt.getTime() - startAt.getTime()) / (1000 * 60 * 60 * 24)),
    );
    const rateMultiplier =
      venue.billingRate === "hourly"
        ? days * 24
        : venue.billingRate === "daily"
          ? days
          : venue.billingRate === "weekly"
            ? Math.ceil(days / 7)
            : venue.billingRate === "monthly"
              ? Math.ceil(days / 30)
              : 1;
    const itemsTotal = venue.price.toNumber() * rateMultiplier;
    const pricingRule = await PricingSvc.resolvePricingRule({
      transactionType: "venue",
      venueId,
      category: venue.category,
    });
    const feePct = pricingRule?.percentage
      ? pricingRule.percentage.toNumber()
      : PLATFORM_FEE_PERCENT;
    const fixedFee = pricingRule?.fixedAmount
      ? pricingRule.fixedAmount.toNumber()
      : 0;
    const platformFeeAmount = itemsTotal * (feePct / 100) + fixedFee;
    return itemsTotal + platformFeeAmount;
  }

  // The Payment row's own `providerReference`, not a field on Booking itself
  // — a direct-venue Booking's money reference lives on the generic Payment
  // model (see BookingSvc.cancelWithRefunds, which reads the same way),
  // unlike AssetBooking/ServiceBooking which each carry their own
  // `paymentTransactionId` column directly.
  private static async getBookingPaymentIntentId(
    bookingId: string,
  ): Promise<string | null> {
    const payments = await PaymentRepo.getBookingPayments(bookingId);
    const paid = payments.find((p) => p.status === PaymentStatus.paid);
    return paid?.providerReference ?? null;
  }

  // Queries other bookings directly (excluding this one by id) rather than
  // reusing AssetBookingRepo.getBookedRanges/ServiceBookingRepo.getBookedDates
  // — both of those include this booking's own current row with no way to
  // exclude it, which would make a booking conflict with its own dates.
  private static async assertAvailable(
    bookingKind: BookingKind,
    listingId: string,
    excludeBookingId: string,
    quantity: number,
    startDate: Date,
    endDate: Date,
  ) {
    if (bookingKind === "asset") {
      const [asset, others] = await Promise.all([
        prisma.asset.findUnique({
          where: { id: listingId },
          select: { quantity: true },
        }),
        prisma.assetBooking.findMany({
          where: {
            assetId: listingId,
            id: { not: excludeBookingId },
            status: { notIn: ["cancelled", "disputed"] },
            startDate: { lt: endDate },
            endDate: { gt: startDate },
          },
          select: { quantity: true },
        }),
      ]);
      const bookedQty = others.reduce((sum, b) => sum + b.quantity, 0);
      if (bookedQty + quantity > (asset?.quantity ?? 0)) {
        throw new Error(
          "Not enough availability for the proposed dates/quantity",
        );
      }
      return;
    }

    const proposedDate = startDate.toISOString().split("T")[0];
    const conflict = await prisma.serviceBooking.findFirst({
      where: {
        serviceId: listingId,
        id: { not: excludeBookingId },
        status: { notIn: ["cancelled", "disputed"] },
        scheduledDate: {
          gte: new Date(`${proposedDate}T00:00:00.000Z`),
          lt: new Date(`${proposedDate}T23:59:59.999Z`),
        },
      },
      select: { id: true },
    });
    if (conflict) {
      throw new Error("The provider already has another booking on that date");
    }
  }

  static async create(input: CreateInput) {
    const {
      bookingKind,
      bookingId,
      requestedById,
      proposedQuantity,
      proposedGuestCount,
      proposedStartDate,
      proposedEndDate,
      reason,
    } = input;

    const existing = await BookingEditRequestRepo.findLatestForBooking(
      bookingKind,
      bookingId,
    );
    if (existing && existing.status === BookingEditRequestStatus.pending) {
      // Expiry is only materialized lazily (on read via getForBooking, or on
      // approve) — a pending row past its expiresAt that nobody has fetched
      // yet would otherwise block a new request forever.
      if (this.expireIfPast(existing)) {
        await BookingEditRequestRepo.updateStatus(
          existing.id,
          BookingEditRequestStatus.expired,
        );
      } else {
        throw new Error(
          "There's already a pending edit request on this booking",
        );
      }
    }

    if (bookingKind === "booking") {
      const booking = await BookingRepo.findById(bookingId);
      if (!booking) throw new Error("Booking not found");
      if (booking.userId !== requestedById) throw new Error("Unauthorized");
      if (!ACTIVE_STATUSES.includes(booking.status))
        throw new Error("This booking can no longer be edited");

      const venueTx = booking.venueTransactions?.[0];
      if (
        !venueTx ||
        booking.venueTransactions.length !== 1 ||
        (booking.assetTransactions?.length ?? 0) > 0 ||
        (booking.serviceTransactions?.length ?? 0) > 0
      ) {
        throw new Error(
          "Only single-provider venue bookings support edit requests",
        );
      }

      if (proposedGuestCount != null) {
        const visibility = await BookingVisibilityRepo.find(bookingId);
        const taken =
          booking.attendees.filter(isOnList).length +
          (visibility?.publicListing?.openSpots ?? 0);
        if (proposedGuestCount < taken) {
          throw new Error(
            `Your guest list and open spots take ${taken} places. Lower them before booking for fewer guests.`,
          );
        }
      }

      const startDate = proposedStartDate
        ? new Date(proposedStartDate)
        : booking.startAt;
      const endDate = proposedEndDate
        ? new Date(proposedEndDate)
        : booking.endAt;

      const proposedTotalAmount = await this.repriceVenue(
        venueTx.venueId,
        startDate,
        endDate,
      );

      const request = await BookingEditRequestRepo.create({
        bookingId,
        requestedById,
        proposedGuestCount: proposedGuestCount ?? null,
        proposedStartDate: proposedStartDate ? startDate : null,
        proposedEndDate: proposedEndDate ? endDate : null,
        currentTotalAmount: booking.totalAmount,
        proposedTotalAmount,
        priceDelta: proposedTotalAmount - booking.totalAmount.toNumber(),
        reason,
        expiresAt: new Date(Date.now() + EXPIRY_HOURS * 60 * 60 * 1000),
      });

      announceToUser(venueTx.providerId, "bookings");
      NotificationService.create({
        userId: venueTx.providerId,
        type: "booking_edit_requested",
        title: "A citizen requested a change to their booking",
        message: `${booking.user?.name ?? "A citizen"} requested a change to their venue booking.`,
        metadata: { link: `/booking/${bookingId}` },
      }).catch((e) =>
        console.error("Failed to notify owner of edit request", e),
      );

      return request;
    }

    if (bookingKind === "asset") {
      const booking = await AssetBookingRepo.findById(bookingId);
      if (!booking) throw new Error("Asset booking not found");
      if (booking.userId !== requestedById) throw new Error("Unauthorized");
      if (!ACTIVE_STATUSES.includes(booking.status))
        throw new Error("This booking can no longer be edited");

      const quantity = proposedQuantity ?? booking.quantity;
      const startDate = proposedStartDate
        ? new Date(proposedStartDate)
        : booking.startDate;
      const endDate = proposedEndDate
        ? new Date(proposedEndDate)
        : booking.endDate;
      if (quantity > booking.asset.quantity)
        throw new Error(`Only ${booking.asset.quantity} unit(s) available`);

      if (proposedStartDate || proposedEndDate || proposedQuantity) {
        await this.assertAvailable(
          "asset",
          booking.assetId,
          bookingId,
          quantity,
          startDate,
          endDate,
        );
      }

      const proposedTotalAmount = await this.reprice(
        "asset",
        booking.assetId,
        booking.asset.ownerId,
        quantity,
        startDate,
        endDate,
      );

      const request = await BookingEditRequestRepo.create({
        assetBookingId: bookingId,
        requestedById,
        proposedQuantity: proposedQuantity ?? null,
        proposedStartDate: proposedStartDate ? startDate : null,
        proposedEndDate: proposedEndDate ? endDate : null,
        currentTotalAmount: booking.totalAmount,
        proposedTotalAmount,
        priceDelta: proposedTotalAmount - booking.totalAmount.toNumber(),
        reason,
        expiresAt: new Date(Date.now() + EXPIRY_HOURS * 60 * 60 * 1000),
      });

      announceToUser(booking.asset.ownerId, "bookings");
      NotificationService.create({
        userId: booking.asset.ownerId,
        type: "booking_edit_requested",
        title: "A citizen requested a change to their booking",
        message: `${booking.user?.name ?? "A citizen"} requested a change to their booking of ${booking.asset.name}.`,
        metadata: { link: `/booking/fulfillment/asset/${bookingId}` },
      }).catch((e) =>
        console.error("Failed to notify owner of edit request", e),
      );

      return request;
    }

    const booking = await ServiceBookingRepo.findById(bookingId);
    if (!booking) throw new Error("Service booking not found");
    if (booking.userId !== requestedById) throw new Error("Unauthorized");
    if (!ACTIVE_STATUSES.includes(booking.status))
      throw new Error("This booking can no longer be edited");

    const startDate = proposedStartDate
      ? new Date(proposedStartDate)
      : booking.scheduledDate;
    const endDate = proposedEndDate
      ? new Date(proposedEndDate)
      : (booking.endDate ?? startDate);

    if (proposedStartDate || proposedEndDate) {
      await this.assertAvailable(
        "service",
        booking.serviceId,
        bookingId,
        1,
        startDate,
        endDate,
      );
    }

    const proposedTotalAmount = await this.reprice(
      "service",
      booking.serviceId,
      booking.service.ownerId,
      1,
      startDate,
      endDate,
    );

    const request = await BookingEditRequestRepo.create({
      serviceBookingId: bookingId,
      requestedById,
      proposedGuestCount: proposedGuestCount ?? null,
      proposedStartDate: proposedStartDate ? startDate : null,
      proposedEndDate: proposedEndDate ? endDate : null,
      currentTotalAmount: booking.totalAmount,
      proposedTotalAmount,
      priceDelta: proposedTotalAmount - booking.totalAmount.toNumber(),
      reason,
      expiresAt: new Date(Date.now() + EXPIRY_HOURS * 60 * 60 * 1000),
    });

    announceToUser(booking.service.ownerId, "bookings");
    NotificationService.create({
      userId: booking.service.ownerId,
      type: "booking_edit_requested",
      title: "A citizen requested a change to their booking",
      message: `${booking.user?.name ?? "A citizen"} requested a change to their booking of ${booking.service.name}.`,
      metadata: { link: `/booking/fulfillment/service/${bookingId}` },
    }).catch((e) => console.error("Failed to notify owner of edit request", e));

    return request;
  }

  private static async loadBookingAndOwner(request: {
    assetBookingId: string | null;
    serviceBookingId: string | null;
    bookingId: string | null;
  }) {
    if (request.bookingId) {
      const booking = await BookingRepo.findById(request.bookingId);
      if (!booking) throw new Error("Booking not found");
      const venueTx = booking.venueTransactions?.[0];
      return {
        bookingKind: "booking" as BookingKind,
        booking,
        ownerId: venueTx?.providerId ?? "",
        citizenId: booking.userId,
      };
    }
    if (request.assetBookingId) {
      const booking = await AssetBookingRepo.findById(request.assetBookingId);
      if (!booking) throw new Error("Asset booking not found");
      return {
        bookingKind: "asset" as BookingKind,
        booking,
        ownerId: booking.asset.ownerId,
        citizenId: booking.userId,
      };
    }
    const booking = await ServiceBookingRepo.findById(
      request.serviceBookingId!,
    );
    if (!booking) throw new Error("Service booking not found");
    return {
      bookingKind: "service" as BookingKind,
      booking,
      ownerId: booking.service.ownerId,
      citizenId: booking.userId,
    };
  }

  private static expireIfPast(request: { status: string; expiresAt: Date }) {
    if (
      request.status === BookingEditRequestStatus.pending &&
      request.expiresAt.getTime() < Date.now()
    ) {
      return true;
    }
    return false;
  }

  static async approve(id: string, respondedById: string) {
    const request = await BookingEditRequestRepo.findById(id);
    if (!request) throw new Error("Edit request not found");

    const { bookingKind, booking, ownerId, citizenId } =
      await this.loadBookingAndOwner(request);
    if (ownerId !== respondedById) throw new Error("Unauthorized");

    // The booking may have been cancelled (by either party, with its own
    // refund already fired) after this request was submitted — approving it
    // anyway would re-activate a cancelled booking's quantity/dates, or try
    // to refund/charge a payment intent that's already been settled by the
    // cancellation. `create` guards this at submission time; this is the
    // same guard at approval time, since state can change in between.
    if (!ACTIVE_STATUSES.includes(booking.status))
      throw new Error("This booking is no longer active");

    if (this.expireIfPast(request)) {
      await BookingEditRequestRepo.updateStatus(
        id,
        BookingEditRequestStatus.expired,
      );
      throw new Error("This edit request has expired");
    }
    if (request.status !== BookingEditRequestStatus.pending)
      throw new Error("This edit request is no longer pending");

    // The slot may have filled since the citizen submitted this request —
    // re-validate before actually applying anything. Cast to the concrete
    // shape here: `booking`'s static type is a union of the asset/service
    // include shapes, but `bookingKind` already guarantees at runtime which
    // one it actually is.
    if (bookingKind === "asset") {
      const assetBooking = booking as typeof booking & {
        assetId: string;
        quantity: number;
        startDate: Date;
        endDate: Date;
      };
      await this.assertAvailable(
        "asset",
        assetBooking.assetId,
        assetBooking.id,
        request.proposedQuantity ?? assetBooking.quantity,
        request.proposedStartDate ?? assetBooking.startDate,
        request.proposedEndDate ?? assetBooking.endDate,
      );
    } else if (bookingKind === "service") {
      const serviceBooking = booking as typeof booking & {
        serviceId: string;
        scheduledDate: Date;
        endDate: Date | null;
      };
      await this.assertAvailable(
        "service",
        serviceBooking.serviceId,
        serviceBooking.id,
        1,
        request.proposedStartDate ?? serviceBooking.scheduledDate,
        request.proposedEndDate ??
          serviceBooking.endDate ??
          serviceBooking.scheduledDate,
      );
    }
    // "booking" (direct venue): no re-check — venue double-booking isn't
    // guarded anywhere in this codebase, including at booking creation
    // itself (BookingSvc.createBooking's venue path never calls
    // AvailabilitySvc.reserve for the venue), so there is nothing to
    // re-validate here that creation-time didn't already skip.

    // The approval wins before any money moves: a second approval at the same
    // moment loses here and refunds or charges nothing (api#787). Everything
    // that can refuse it is above.
    const claimed = await prisma.bookingEditRequest.updateMany({
      where: { id, status: BookingEditRequestStatus.pending },
      data: {
        status: BookingEditRequestStatus.approved,
        respondedById,
        respondedAt: new Date(),
      },
    });
    if (claimed.count === 0)
      throw new Error("This edit request is no longer pending");

    try {
      const priceDelta = request.priceDelta.toNumber();

      if (priceDelta > 0) {
        const paymentIntent = await stripe.paymentIntents.create(
          {
            amount: toStripeCents(priceDelta),
            currency: "php",
            metadata: { bookingEditRequestId: id },
            description: "Booking change — price difference",
            automatic_payment_methods: { enabled: true },
          },
          { idempotencyKey: `booking-edit-delta-${id}` },
        );
        const updated = await BookingEditRequestRepo.updateStatus(
          id,
          BookingEditRequestStatus.approved,
          {
            respondedById,
            respondedAt: new Date(),
            deltaPaymentIntentId: paymentIntent.id,
          },
        );
        this.notifyApproved(bookingKind, citizenId, request, true);
        return { ...updated, deltaClientSecret: paymentIntent.client_secret };
      }

      if (priceDelta < 0) {
        const paymentTransactionId =
          bookingKind === "booking"
            ? await this.getBookingPaymentIntentId(booking.id)
            : (booking as { paymentTransactionId?: string | null })
                .paymentTransactionId;
        let refundId: string | null = null;
        if (paymentTransactionId?.startsWith("pi_")) {
          const sr = await stripe.refunds.create(
            {
              payment_intent: paymentTransactionId,
              amount: toStripeCents(Math.abs(priceDelta)),
            },
            { idempotencyKey: `booking-edit-refund-${id}` },
          );
          refundId = sr.id;
          // A claim released after the refund went out is retried with the same
          // Stripe refund: it gets one row.
          const known = await prisma.refund.findFirst({
            where: { providerReference: sr.id },
            select: { id: true },
          });
          if (!known)
            await prisma.refund.create({
              data: {
                ...(bookingKind === "asset"
                  ? { assetBookingId: booking.id }
                  : bookingKind === "service"
                    ? { serviceBookingId: booking.id }
                    : { bookingId: booking.id }),
                amount: Math.abs(priceDelta),
                providerReference: sr.id,
                status:
                  sr.status === "succeeded"
                    ? RefundStatus.succeeded
                    : RefundStatus.pending,
                reason: "Booking edit request — price decreased",
              },
            });
        }

        await this.applyChange(bookingKind, request);
        const updated = await BookingEditRequestRepo.updateStatus(
          id,
          BookingEditRequestStatus.approved,
          {
            respondedById,
            respondedAt: new Date(),
            appliedAt: new Date(),
            deltaRefundId: refundId,
          },
        );
        this.notifyApproved(bookingKind, citizenId, request, false);
        announceToAdmins("bookings");
        return updated;
      }

      await this.applyChange(bookingKind, request);
      const updated = await BookingEditRequestRepo.updateStatus(
        id,
        BookingEditRequestStatus.approved,
        { respondedById, respondedAt: new Date(), appliedAt: new Date() },
      );
      this.notifyApproved(bookingKind, citizenId, request, false);
      announceToAdmins("bookings");
      return updated;
    } catch (e) {
      // Nothing was applied: the provider can approve again. The Stripe calls
      // above carry idempotency keys, so a second try reuses what went out.
      await prisma.bookingEditRequest.updateMany({
        where: { id, appliedAt: null, deltaPaymentIntentId: null },
        data: {
          status: BookingEditRequestStatus.pending,
          respondedById: null,
          respondedAt: null,
        },
      });
      throw e;
    }
  }

  // A direct-venue Booking's citizen-facing page is /booking/:id — there's
  // no /booking/fulfillment/booking/:id route (that path only ever existed
  // for asset/service), unlike the asset/service kinds below.
  private static fulfillmentLink(
    bookingKind: BookingKind,
    bookingId: string | null,
  ): string {
    return bookingKind === "booking"
      ? `/booking/${bookingId}`
      : `/booking/fulfillment/${bookingKind}/${bookingId}`;
  }

  private static notifyApproved(
    bookingKind: BookingKind,
    citizenId: string,
    request: {
      assetBookingId: string | null;
      serviceBookingId: string | null;
      bookingId: string | null;
    },
    paymentRequired: boolean,
  ) {
    announceToUser(citizenId, "bookings");
    const bookingId =
      request.assetBookingId ?? request.serviceBookingId ?? request.bookingId;
    NotificationService.create({
      userId: citizenId,
      type: "booking_edit_approved",
      title: "Your booking change was approved",
      message: paymentRequired
        ? "The provider approved your requested change. Pay the price difference to confirm it."
        : "The provider approved your requested change — it's already been applied.",
      metadata: { link: this.fulfillmentLink(bookingKind, bookingId) },
    }).catch((e) => console.error("Failed to notify citizen of approval", e));
  }

  private static async applyChange(
    bookingKind: BookingKind,
    request: {
      id: string;
      assetBookingId: string | null;
      serviceBookingId: string | null;
      bookingId: string | null;
      proposedQuantity: number | null;
      proposedGuestCount: number | null;
      proposedStartDate: Date | null;
      proposedEndDate: Date | null;
      proposedTotalAmount: Prisma.Decimal;
    },
  ) {
    if (bookingKind === "asset") {
      await prisma.assetBooking.update({
        where: { id: request.assetBookingId! },
        data: {
          quantity: request.proposedQuantity ?? undefined,
          startDate: request.proposedStartDate ?? undefined,
          endDate: request.proposedEndDate ?? undefined,
          totalAmount: request.proposedTotalAmount,
        },
      });
      return;
    }
    if (bookingKind === "service") {
      await prisma.serviceBooking.update({
        where: { id: request.serviceBookingId! },
        data: {
          guestCount: request.proposedGuestCount ?? undefined,
          scheduledDate: request.proposedStartDate ?? undefined,
          endDate: request.proposedEndDate ?? undefined,
          totalAmount: request.proposedTotalAmount,
        },
      });
      return;
    }

    // "booking" (direct venue): also keeps the Event's own mirrored
    // startAt/endAt/guestCount/totalAmount in sync (a direct-venue Booking's
    // Event exists 1:1 for it and duplicates these fields — see the schema
    // comment on Event.discountAmount), and strips this reprice's flat 5%
    // platform fee back out of the new total so the venue's
    // EventVenueTransaction.agreedPrice — what PayoutSvc actually pays out
    // — moves together with the price change instead of going stale.
    const moved = await prisma.$transaction(async (tx) => {
      const booking = await tx.booking.update({
        where: { id: request.bookingId! },
        data: {
          guestCount: request.proposedGuestCount ?? undefined,
          startAt: request.proposedStartDate ?? undefined,
          endAt: request.proposedEndDate ?? undefined,
          totalAmount: request.proposedTotalAmount,
        },
      });
      // Places may have been filled or opened since this was asked for.
      await BookingVisibilityRepo.fitToGuests(tx, booking.id);

      const event = await tx.event.update({
        where: { id: booking.eventId },
        data: {
          guestCount: request.proposedGuestCount ?? undefined,
          startAt: request.proposedStartDate ?? undefined,
          endAt: request.proposedEndDate ?? undefined,
          totalAmount: request.proposedTotalAmount,
        },
      });

      const discountedItemsTotal = request.proposedTotalAmount.div(1.05);
      await tx.eventVenueTransaction.updateMany({
        where: { eventId: booking.eventId },
        data: { agreedPrice: discountedItemsTotal },
      });
      return { id: booking.id, startAt: booking.startAt, name: event.name };
    });
    // A new start date: the guest list hears it too (api#588).
    if (request.proposedStartDate) {
      await tellGuestsNewDate(moved.id, moved.name, moved.startAt);
    }
  }

  static async confirmDeltaPayment(id: string, requesterId: string) {
    const request = await BookingEditRequestRepo.findById(id);
    if (!request) throw new Error("Edit request not found");
    if (request.status !== BookingEditRequestStatus.approved)
      throw new Error("This edit request isn't awaiting payment");
    if (!request.deltaPaymentIntentId)
      throw new Error("No payment is pending for this edit request");

    const { bookingKind, citizenId } = await this.loadBookingAndOwner(request);
    if (citizenId !== requesterId) throw new Error("Unauthorized");

    const pi = await stripe.paymentIntents.retrieve(
      request.deltaPaymentIntentId,
    );
    if (pi.status !== "succeeded")
      throw new Error("Payment has not completed yet");

    await this.applyChange(bookingKind, request);
    const updated = await BookingEditRequestRepo.updateStatus(
      id,
      BookingEditRequestStatus.approved,
      { appliedAt: new Date() },
    );
    announceToUser(citizenId, "bookings");
    announceToAdmins("bookings");
    return updated;
  }

  static async decline(
    id: string,
    respondedById: string,
    declineReason?: string,
  ) {
    const request = await BookingEditRequestRepo.findById(id);
    if (!request) throw new Error("Edit request not found");
    const { bookingKind, ownerId, citizenId } =
      await this.loadBookingAndOwner(request);
    if (ownerId !== respondedById) throw new Error("Unauthorized");
    if (request.status !== BookingEditRequestStatus.pending)
      throw new Error("This edit request is no longer pending");

    const updated = await BookingEditRequestRepo.updateStatus(
      id,
      BookingEditRequestStatus.declined,
      { respondedById, respondedAt: new Date(), declineReason },
    );

    announceToUser(citizenId, "bookings");
    const bookingId =
      request.assetBookingId ?? request.serviceBookingId ?? request.bookingId;
    NotificationService.create({
      userId: citizenId,
      type: "booking_edit_declined",
      title: "Your booking change request was declined",
      message: declineReason
        ? `The provider declined your request: ${declineReason}`
        : "The provider declined your requested change.",
      metadata: { link: this.fulfillmentLink(bookingKind, bookingId) },
    }).catch((e) => console.error("Failed to notify citizen of decline", e));

    return updated;
  }

  static async withdraw(id: string, requesterId: string) {
    const request = await BookingEditRequestRepo.findById(id);
    if (!request) throw new Error("Edit request not found");
    const { citizenId } = await this.loadBookingAndOwner(request);
    if (citizenId !== requesterId) throw new Error("Unauthorized");
    if (request.status !== BookingEditRequestStatus.pending)
      throw new Error("This edit request is no longer pending");

    return BookingEditRequestRepo.updateStatus(
      id,
      BookingEditRequestStatus.withdrawn,
    );
  }

  static async getForBooking(
    bookingKind: BookingKind,
    bookingId: string,
    viewerId: string,
    canReadAll = false,
  ) {
    const request = await BookingEditRequestRepo.findLatestForBooking(
      bookingKind,
      bookingId,
    );
    if (!request) return null;

    // Only the booking's two sides (and admins who can read every booking)
    // see its edit request. Anyone else gets the same answer as "none", so a
    // booking id reveals nothing, and their lookup can't expire it (api#681).
    const { ownerId, citizenId } = await this.loadBookingAndOwner(request);
    if (viewerId !== ownerId && viewerId !== citizenId && !canReadAll) {
      return null;
    }

    const isExpired = this.expireIfPast(request);
    const status = isExpired
      ? BookingEditRequestStatus.expired
      : request.status;
    if (isExpired) {
      await BookingEditRequestRepo.updateStatus(
        request.id,
        BookingEditRequestStatus.expired,
      );
    }

    const isPending = status === BookingEditRequestStatus.pending;

    // The provider's `approve` response carries the delta PaymentIntent's
    // client_secret at creation time, but the *citizen* is who actually pays
    // it — they need it too, on a later request, once the change is
    // approved and still awaiting that payment.
    //
    // There's no webhook wired to this PaymentIntent (it carries
    // bookingEditRequestId, not bookingId, so the generic
    // payment_intent.succeeded handler doesn't recognize it) and the
    // frontend applies the change via a single client-side confirm call
    // right after Stripe reports success — if that call never lands (closed
    // tab, dropped network), Stripe has the money but the change is never
    // applied. Since this lookup already retrieves the PaymentIntent, it
    // self-heals here: if Stripe already has it as succeeded, apply the
    // change now instead of just handing back the client secret again.
    let deltaClientSecret: string | null = null;
    if (
      viewerId === citizenId &&
      status === BookingEditRequestStatus.approved &&
      !request.appliedAt &&
      request.deltaPaymentIntentId
    ) {
      try {
        const pi = await stripe.paymentIntents.retrieve(
          request.deltaPaymentIntentId,
        );
        if (pi.status === "succeeded") {
          await this.applyChange(bookingKind, request);
          const applied = await BookingEditRequestRepo.updateStatus(
            request.id,
            BookingEditRequestStatus.approved,
            { appliedAt: new Date() },
          );
          announceToUser(citizenId, "bookings");
          announceToAdmins("bookings");
          return {
            ...applied,
            deltaClientSecret: null,
            canApprove: false,
            canDecline: false,
            canWithdraw: false,
          };
        }
        deltaClientSecret = pi.client_secret;
      } catch (e) {
        console.error("Failed to retrieve delta PaymentIntent", e);
      }
    }

    return {
      ...request,
      status,
      deltaClientSecret,
      canApprove: isPending && viewerId === ownerId,
      canDecline: isPending && viewerId === ownerId,
      canWithdraw: isPending && viewerId === citizenId,
    };
  }
}
