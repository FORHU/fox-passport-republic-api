import Stripe from "stripe";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import {
  BookingEditRequest,
  BookingEditRequestStatus,
  PaymentStatus,
  Prisma,
  RefundStatus,
} from "@prisma/client";
import BookingEditRequestRepo from "./booking-edit-request.repository";
import { changeOf, OPEN_CHANGE, type BookingKind } from "./open-changes";
import {
  amountsOf,
  billedPeriods,
  originalPriceLines,
  priceBookingChange,
  type BookedScope,
  type CurrentOffer,
  type PriceLineTerms,
  type StoredPriceLine,
} from "../pricing/booking-price-lines";
import AssetBookingRepo from "../asset-booking/asset-booking.repository";
import ServiceBookingRepo from "../service-booking/service-booking.repository";
import BookingRepo from "../booking/booking.repository";
import BookingVisibilityRepo from "../booking-visibility/booking-visibility.repository";
import AvailabilitySvc from "../availability/availability.service";
import { agreedPolicy } from "../cancellation-policy/agreed-policy";
import PaymentRepo from "../payment/payment.repository";
import PayableRepo from "../payment/payable.repository";
import {
  itemPayments,
  refundBookingChange,
  type RefundablePayment,
} from "../refund/item-booking-refund";
import RefundSvc from "../refund/refund.service";
import PricingSvc from "../pricing/pricing.service";
import { PRICE_CHANGED } from "../pricing/price-quote";
import { PLATFORM_FEE_PERCENT, STRIPE_SECRET_KEY } from "../../config";
import { AppError } from "../../utils/errors";
import { bookingCache } from "../../utils/cache-namespaces";
import { currencyForCountry, toStripeAmount } from "../../utils/currency";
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

const HOUR = 3_600_000;
/** How long the provider has to answer, and the citizen then has to pay. */
const EXPIRY_HOURS = 48;
const ACTIVE_STATUSES = ["pending", "confirmed", "active"] as const;
const isActive = (status: string) =>
  (ACTIVE_STATUSES as readonly string[]).includes(status);
const PAID_STATUSES: PaymentStatus[] = [
  PaymentStatus.paid,
  PaymentStatus.partially_refunded,
];
const D = (n: Prisma.Decimal | number | string) => new Prisma.Decimal(n);

// "booking" only ever targets a direct-venue Booking (BookingSvc.createBooking's
// `venueId && !eventId` path): one provider, one venue, one price. A package
// booking keeps an agreed price per Supplier line and changes through
// EventEditSvc / EventRescheduleSvc, which never price an agreed line again.
interface ChangeInput {
  bookingKind: BookingKind;
  bookingId: string;
  requestedById: string;
  proposedQuantity?: number;
  proposedGuestCount?: number;
  proposedStartDate?: string;
  proposedEndDate?: string;
}

interface CreateInput extends ChangeInput {
  reason?: string;
  /** The price difference the person was shown; refused when it moved. */
  quotedDelta?: number;
}

/** A price row as a quote carries it: every amount a plain number. */
interface QuoteLine {
  kind: PriceLineTerms["kind"];
  item: PriceLineTerms["item"];
  reversesId?: string | null;
  units: number;
  unitPrice: number;
  billingRate: string;
  includedGuests: number | null;
  itemsAmount: number;
  discountAmount: number;
  feePercent: number;
  fixedFeeAmount: number;
  platformFeeAmount: number;
  totalAmount: number;
  refundPercent: number | null;
  estimated?: boolean;
}

/**
 * What a change costs, as the person asking, the provider and the payment all
 * see it. Stored with the request, and the change is applied from it.
 */
export interface BookingChangeQuote {
  currency: string;
  currentTotal: number;
  /** Bought now, at today's price: no discount and no second fixed fee. */
  added: {
    itemsAmount: number;
    platformFeeAmount: number;
    totalAmount: number;
  };
  /** Taken off, at the price paid for it, after the cancellation policy. */
  removed: {
    itemsAmount: number;
    discountAmount: number;
    platformFeeAmount: number;
    refundPercent: number;
    totalAmount: number;
  };
  /** added - removed: paid when positive, refunded when negative. */
  priceDelta: number;
  newTotal: number;
  paymentRequired: boolean;
  lines: QuoteLine[];
}

/** One booking of any kind, with what pricing a change to it needs. */
interface LoadedBooking {
  kind: BookingKind;
  id: string;
  ownerId: string;
  citizenId: string;
  citizenName: string | null;
  /** How the provider's notification names it. */
  label: string;
  listingId: string;
  status: string;
  paid: boolean;
  scope: BookedScope;
  offer: CurrentOffer;
  offerCurrency: string | null;
  stock: number | null;
  category: string;
  location: string | null;
  total: Prisma.Decimal;
  discount: Prisma.Decimal;
  platformFee: Prisma.Decimal;
  voucherId: string | null;
  payments: RefundablePayment[];
  policySnapshot: Prisma.JsonValue | null;
  policy: Parameters<typeof RefundSvc.computeRefund>[1];
  /** Venue bookings: the event and Supplier line that mirror it. */
  eventId: string | null;
  venueLineId: string | null;
}

const pricedAs = (kind: BookingKind) =>
  kind === "booking" ? ("venue" as const) : ("item" as const);

/** A service booked for one moment has no length: moving it moves its end. */
const endOf = (
  b: LoadedBooking,
  startAt: Date,
  end: Date | null | undefined,
) => {
  if (end) return end;
  const { startAt: from, endAt: to } = b.scope;
  return b.kind === "service" && from.getTime() === to.getTime() ? startAt : to;
};

export default class BookingEditRequestSvc {
  private static async load(
    kind: BookingKind,
    id: string,
  ): Promise<LoadedBooking> {
    if (kind === "asset") {
      const b = await AssetBookingRepo.findById(id);
      if (!b) throw new Error("Asset booking not found");
      return {
        kind,
        id,
        ownerId: b.asset.ownerId,
        citizenId: b.userId,
        citizenName: b.user?.name ?? null,
        label: `their booking of ${b.asset.name}`,
        listingId: b.assetId,
        status: b.status,
        paid: PAID_STATUSES.includes(b.paymentStatus),
        scope: {
          startAt: b.startDate,
          endAt: b.endDate,
          quantity: b.quantity,
          guestCount: 1,
        },
        offer: { price: b.asset.price, billingRate: b.asset.billingRate },
        offerCurrency: b.asset.currency,
        stock: b.asset.quantity,
        category: b.asset.category,
        location: null,
        total: b.totalAmount,
        discount: b.discountAmount,
        platformFee: b.platformFeeAmount,
        voucherId: b.voucherId,
        payments: await itemPayments("asset", b),
        policySnapshot: b.cancellationPolicySnapshot,
        policy: b.asset.cancellationPolicy ?? null,
        eventId: null,
        venueLineId: null,
      };
    }

    if (kind === "service") {
      const b = await ServiceBookingRepo.findById(id);
      if (!b) throw new Error("Service booking not found");
      return {
        kind,
        id,
        ownerId: b.service.ownerId,
        citizenId: b.userId,
        citizenName: b.user?.name ?? null,
        label: `their booking of ${b.service.name}`,
        listingId: b.serviceId,
        status: b.status,
        paid: PAID_STATUSES.includes(b.paymentStatus),
        scope: {
          startAt: b.scheduledDate,
          endAt: b.endDate ?? b.scheduledDate,
          quantity: 1,
          guestCount: b.guestCount,
        },
        offer: { price: b.service.price, billingRate: b.service.billingRate },
        offerCurrency: b.service.currency,
        stock: null,
        category: b.service.category,
        location: b.location,
        total: b.totalAmount,
        discount: b.discountAmount,
        platformFee: b.platformFeeAmount,
        voucherId: b.voucherId,
        payments: await itemPayments("service", b),
        policySnapshot: b.cancellationPolicySnapshot,
        policy: b.service.cancellationPolicy ?? null,
        eventId: null,
        venueLineId: null,
      };
    }

    const b = await BookingRepo.findById(id);
    if (!b) throw new Error("Booking not found");
    const line = b.venueTransactions?.[0];
    if (
      !line ||
      b.venueTransactions.length !== 1 ||
      (b.assetTransactions?.length ?? 0) > 0 ||
      (b.serviceTransactions?.length ?? 0) > 0 ||
      // A package or an Event Foxer's quote with a single venue is still priced
      // per line, with a commission this formula doesn't have.
      b.event?.templateId ||
      line.commissionPct != null
    ) {
      throw new Error(
        "Only single-provider venue bookings support edit requests",
      );
    }
    const [payments, venue] = await Promise.all([
      PaymentRepo.getBookingPayments(id),
      prisma.venue.findUniqueOrThrow({
        where: { id: line.venueId },
        include: { cancellationPolicy: { include: { rules: true } } },
      }),
    ]);
    const paid = payments.filter((p) => PAID_STATUSES.includes(p.status));
    return {
      kind,
      id,
      ownerId: line.providerId,
      citizenId: b.userId,
      citizenName: b.user?.name ?? null,
      label: "their venue booking",
      listingId: line.venueId,
      status: b.status,
      paid: paid.length > 0,
      scope: {
        startAt: b.startAt,
        endAt: b.endAt,
        quantity: 1,
        guestCount: b.guestCount,
      },
      offer: {
        price: venue.price,
        billingRate: venue.billingRate,
        capacity: venue.capacity,
        extraGuestRate: venue.extraGuestRate,
      },
      offerCurrency: null,
      stock: null,
      category: venue.category,
      location: null,
      total: b.totalAmount,
      discount: b.event.discountAmount ?? D(0),
      // What the venue was promised is on its line, net of the discount; the
      // rest of the total is the fee that was charged.
      platformFee: b.totalAmount.minus(line.agreedPrice),
      voucherId: b.event.voucherId ?? null,
      payments: paid
        .filter((p) => p.providerReference?.startsWith("pi_"))
        .sort((x, y) => (y.paidAt?.getTime() ?? 0) - (x.paidAt?.getTime() ?? 0))
        .map((p) => ({
          id: p.id,
          intent: p.providerReference!,
          amount: p.amount,
        })),
      policySnapshot: b.cancellationPolicySnapshot,
      policy: venue.cancellationPolicy,
      eventId: b.eventId,
      venueLineId: line.id,
    };
  }

  private static kindOf(request: BookingEditRequest): [BookingKind, string] {
    if (request.bookingId) return ["booking", request.bookingId];
    if (request.assetBookingId) return ["asset", request.assetBookingId];
    return ["service", request.serviceBookingId!];
  }

  /** Today's percentage fee, resolved as a new booking of the listing would be. */
  private static async feePercentNow(b: LoadedBooking): Promise<number> {
    if (b.kind !== "booking") {
      const { default: PassportSvc } =
        await import("../passport/passport.service");
      const perk = b.kind === "asset" ? "lower_fees" : "service_lower_fees";
      if (await PassportSvc.hasPerk(b.ownerId, perk)) return 0;
    }
    const rule = await PricingSvc.resolvePricingRule({
      transactionType: b.kind === "booking" ? "venue" : b.kind,
      category: b.category,
    });
    return rule?.percentage ? rule.percentage.toNumber() : PLATFORM_FEE_PERCENT;
  }

  /**
   * The rows a booking made before api#851 would have had, from its own stored
   * totals: exact when the listing still prices it the same, otherwise with an
   * average unit price (`estimated`). The totals are what was charged either way.
   */
  private static linesFromTotals(b: LoadedBooking): PriceLineTerms[] {
    const priced = pricedAs(b.kind);
    const net = b.total.minus(b.platformFee);
    const items = net.plus(b.discount);
    const units =
      billedPeriods(priced, b.offer.billingRate, b.scope) * b.scope.quantity;
    const capacity = b.offer.capacity ?? 0;
    const extraRate = b.offer.extraGuestRate ?? D(0);
    const extraUnits =
      priced === "venue" && b.offer.extraGuestRate
        ? Math.max(0, b.scope.guestCount - capacity) * units
        : 0;
    const exact = b.offer.price
      .mul(units)
      .plus(extraRate.mul(extraUnits))
      .toDecimalPlaces(2)
      .equals(items);
    // A fee above the price itself was a fixed one, not a percentage.
    const feePercent = net.gt(0) ? b.platformFee.div(net).mul(100) : D(0);
    const isFixed = net.lte(0) || feePercent.gt(100);
    return originalPriceLines({
      itemsTotal: items,
      discountAmount: b.discount,
      platformFeeAmount: b.platformFee,
      totalAmount: b.total,
      feePercent: isFixed ? 0 : feePercent.toDecimalPlaces(4),
      fixedFee: isFixed ? b.platformFee : 0,
      unitPrice: exact ? b.offer.price : items.div(units),
      billingRate: b.offer.billingRate,
      units,
      includedGuests:
        priced === "item"
          ? null
          : exact
            ? capacity
            : Math.max(capacity, b.scope.guestCount),
      extraGuests:
        exact && extraUnits > 0
          ? { unitPrice: extraRate, units: extraUnits }
          : null,
      estimated: !exact,
    });
  }

  private static storedLines(kind: BookingKind, id: string) {
    return prisma.bookingPriceLine.findMany({
      where: changeOf(kind, id),
      orderBy: { createdAt: "asc" },
    });
  }

  /** A booking's price rows, written now for one made before they existed. */
  private static async ensureLines(
    b: LoadedBooking,
  ): Promise<StoredPriceLine[]> {
    const stored = await this.storedLines(b.kind, b.id);
    if (stored.length > 0) return stored;
    // Fixed ids, so two people asking at once write them once.
    await prisma.bookingPriceLine.createMany({
      data: this.linesFromTotals(b).map((l) => ({
        ...l,
        ...changeOf(b.kind, b.id),
        id: `${b.id}:${l.item}`,
      })),
      skipDuplicates: true,
    });
    return this.storedLines(b.kind, b.id);
  }

  /** The checks and the price of a change, the same for a preview and a request. */
  private static async priceChange(input: ChangeInput) {
    const { bookingKind: kind, proposedGuestCount } = input;
    const b = await this.load(kind, input.bookingId);
    if (b.citizenId !== input.requestedById) throw new Error("Unauthorized");
    if (!isActive(b.status))
      throw new Error("This booking can no longer be edited");
    if (kind === "booking" && proposedGuestCount != null) {
      const [booking, visibility] = await Promise.all([
        BookingRepo.findById(b.id),
        BookingVisibilityRepo.find(b.id),
      ]);
      const taken =
        (booking?.attendees ?? []).filter(isOnList).length +
        (visibility?.publicListing?.openSpots ?? 0);
      if (proposedGuestCount < taken) {
        throw new Error(
          `Your guest list and open spots take ${taken} places. Lower them before booking for fewer guests.`,
        );
      }
    }

    // Its own payment still charges the whole total, so a difference paid
    // on top of that would be charged twice.
    if (!b.paid && b.total.gt(0)) {
      throw new AppError(
        "Pay for this booking first, then ask for the change.",
        409,
        "BOOKING_NOT_PAID",
      );
    }

    const startAt = input.proposedStartDate
      ? new Date(input.proposedStartDate)
      : b.scope.startAt;
    const proposed: BookedScope = {
      startAt,
      endAt: endOf(
        b,
        startAt,
        input.proposedEndDate ? new Date(input.proposedEndDate) : null,
      ),
      quantity:
        kind === "asset"
          ? (input.proposedQuantity ?? b.scope.quantity)
          : b.scope.quantity,
      guestCount: proposedGuestCount ?? b.scope.guestCount,
    };
    if (b.stock !== null && proposed.quantity > b.stock)
      throw new Error(`Only ${b.stock} unit(s) available`);

    const { refundPercent } = RefundSvc.computeRefund(
      b.scope.startAt,
      agreedPolicy(b.policySnapshot, b.policy),
    );
    const priced = priceBookingChange({
      kind: pricedAs(kind),
      lines: await this.ensureLines(b),
      current: b.scope,
      proposed,
      offer: b.offer,
      feePercent: await this.feePercentNow(b),
      refundPercent,
    });

    const payable = await PayableRepo.find(b.id);
    const currency = currencyForCountry(payable?.country);
    if (
      priced.addedTotal.gt(0) &&
      b.offerCurrency &&
      b.offerCurrency.toUpperCase() !== currency
    ) {
      throw new AppError(
        `This listing is priced in another currency than ${currency}, so nothing can be added to this booking.`,
        409,
        "CURRENCY_MISMATCH",
      );
    }

    await prisma.$transaction((tx) => this.assertFree(tx, b, proposed));

    const added = amountsOf(priced.lines.filter((l) => l.kind === "addition"));
    const removed = amountsOf(
      priced.lines.filter((l) => l.kind === "reduction"),
    );
    // Never -0, which a JSON reader would show as a refund of nothing.
    const n = (d: Prisma.Decimal) => (d.isZero() ? 0 : d.toNumber());
    const quote: BookingChangeQuote = {
      currency,
      currentTotal: n(b.total),
      added: {
        itemsAmount: n(added.items),
        platformFeeAmount: n(added.platformFee),
        totalAmount: n(added.total),
      },
      removed: {
        itemsAmount: n(removed.items.neg()),
        discountAmount: n(removed.discount.neg()),
        platformFeeAmount: n(removed.platformFee.neg()),
        refundPercent,
        totalAmount: n(removed.total.neg()),
      },
      priceDelta: n(priced.delta),
      newTotal: n(b.total.plus(priced.delta)),
      paymentRequired: priced.delta.gt(0),
      lines: priced.lines.map((l) => ({
        ...l,
        units: n(l.units),
        unitPrice: n(l.unitPrice),
        itemsAmount: n(l.itemsAmount),
        discountAmount: n(l.discountAmount),
        feePercent: n(l.feePercent),
        fixedFeeAmount: n(l.fixedFeeAmount),
        platformFeeAmount: n(l.platformFeeAmount),
        totalAmount: n(l.totalAmount),
        refundPercent: l.refundPercent == null ? null : n(l.refundPercent),
      })),
    };
    return { b, quote, delta: priced.delta };
  }

  /**
   * The new dates and units are free, this booking aside. Taking something off
   * without moving needs nothing free, so a day blocked since doesn't stop it.
   */
  private static async assertFree(
    tx: AppTransactionClient,
    b: LoadedBooking,
    proposed: BookedScope,
  ) {
    const inside =
      proposed.startAt >= b.scope.startAt && proposed.endAt <= b.scope.endAt;
    if (inside && proposed.quantity <= b.scope.quantity) return;
    const item = {
      itemId: b.listingId,
      dateRange: { start: proposed.startAt, end: proposed.endAt },
    };
    if (b.kind === "booking") {
      await AvailabilitySvc.validateForCheckout(tx, b.id, [
        { ...item, kind: "venue" },
      ]);
      return;
    }
    await AvailabilitySvc.reserve(tx, [
      {
        ...item,
        kind: b.kind,
        quantity: b.kind === "asset" ? proposed.quantity : undefined,
        location: b.location,
        excludeItemBookingId: b.id,
      },
    ]);
  }

  private static proposedScope(
    b: LoadedBooking,
    request: BookingEditRequest,
  ): BookedScope {
    const startAt = request.proposedStartDate ?? b.scope.startAt;
    return {
      startAt,
      endAt: endOf(b, startAt, request.proposedEndDate),
      quantity: request.proposedQuantity ?? b.scope.quantity,
      guestCount: request.proposedGuestCount ?? b.scope.guestCount,
    };
  }

  /** What a change would cost, before it is asked for. */
  static async preview(input: ChangeInput): Promise<BookingChangeQuote> {
    return (await this.priceChange(input)).quote;
  }

  static async create(input: CreateInput) {
    const { bookingKind, bookingId, requestedById, reason } = input;
    const { b, quote, delta } = await this.priceChange(input);
    if (
      input.quotedDelta !== undefined &&
      !D(input.quotedDelta).toDecimalPlaces(2).equals(delta)
    ) {
      throw new AppError(
        "The price has changed since you saw it. Check the new price, then ask again.",
        409,
        PRICE_CHANGED,
        { quote },
      );
    }

    const existing = await BookingEditRequestRepo.findLatestForBooking(
      bookingKind,
      bookingId,
    );
    if (existing) await this.closeIfLapsed(existing);

    const request = await prisma.$transaction(async (tx) => {
      // One open change per booking: a second one would be priced against a
      // booking the first is about to alter.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking-change:${bookingId}`}))`;
      const open = await tx.bookingEditRequest.findFirst({
        where: { ...changeOf(bookingKind, bookingId), ...OPEN_CHANGE },
        select: { status: true },
      });
      if (open) {
        throw new Error(
          open.status === BookingEditRequestStatus.pending
            ? "There's already a pending edit request on this booking"
            : "An approved change on this booking is waiting to be paid. Pay for it or withdraw it first.",
        );
      }
      return tx.bookingEditRequest.create({
        data: {
          ...changeOf(bookingKind, bookingId),
          requestedById,
          proposedQuantity:
            bookingKind === "asset" ? (input.proposedQuantity ?? null) : null,
          proposedGuestCount:
            bookingKind === "asset" ? null : (input.proposedGuestCount ?? null),
          proposedStartDate: input.proposedStartDate
            ? new Date(input.proposedStartDate)
            : null,
          proposedEndDate: input.proposedEndDate
            ? new Date(input.proposedEndDate)
            : null,
          currentTotalAmount: b.total,
          proposedTotalAmount: b.total.plus(delta),
          priceDelta: delta,
          priceQuote: quote as unknown as Prisma.InputJsonValue,
          reason,
          expiresAt: new Date(Date.now() + EXPIRY_HOURS * HOUR),
        },
      });
    });

    announceToUser(b.ownerId, "bookings");
    NotificationService.create({
      userId: b.ownerId,
      type: "booking_edit_requested",
      title: "A citizen requested a change to their booking",
      message: `${b.citizenName ?? "A citizen"} requested a change to ${b.label}.`,
      metadata: { link: this.fulfillmentLink(bookingKind, bookingId) },
    }).catch((e) => console.error("Failed to notify owner of edit request", e));

    return request;
  }

  private static async loadBookingAndOwner(request: BookingEditRequest) {
    const [bookingKind, id] = this.kindOf(request);
    const booking = await this.load(bookingKind, id);
    return {
      bookingKind,
      booking,
      ownerId: booking.ownerId,
      citizenId: booking.citizenId,
    };
  }

  private static isLapsed(request: BookingEditRequest) {
    return (
      !request.appliedAt &&
      (request.status === BookingEditRequestStatus.pending ||
        (request.status === BookingEditRequestStatus.approved &&
          !!request.deltaPaymentIntentId)) &&
      request.expiresAt.getTime() < Date.now()
    );
  }

  /**
   * Ends a request nobody answered, or an approved one nobody paid for, in time.
   * Its payment is cancelled at Stripe first, so it can't be paid afterwards;
   * one that was paid just before is applied instead.
   */
  private static async closeIfLapsed(
    request: BookingEditRequest,
  ): Promise<BookingEditRequest> {
    if (!this.isLapsed(request)) return request;
    if (request.deltaPaymentIntentId) {
      try {
        await stripe.paymentIntents.cancel(request.deltaPaymentIntentId);
      } catch {
        const pi = await stripe.paymentIntents.retrieve(
          request.deltaPaymentIntentId,
        );
        if (pi.status === "succeeded") return this.settlePayment(request.id);
        if (pi.status !== "canceled") return request;
      }
    }
    await prisma.bookingEditRequest.updateMany({
      where: { id: request.id, status: request.status, appliedAt: null },
      data: { status: BookingEditRequestStatus.expired },
    });
    return (await BookingEditRequestRepo.findById(request.id))!;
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
    if (!isActive(booking.status))
      throw new Error("This booking is no longer active");
    if (request.status !== BookingEditRequestStatus.pending)
      throw new Error("This edit request is no longer pending");
    if (this.isLapsed(request)) {
      await this.closeIfLapsed(request);
      throw new Error("This edit request has expired");
    }
    this.assertUnchanged(booking, request);

    // The slot may have filled since the citizen submitted this request.
    await prisma.$transaction((tx) =>
      this.assertFree(tx, booking, this.proposedScope(booking, request)),
    );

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
      const { priceDelta } = request;
      const currency = this.quoteOf(request)?.currency ?? "PHP";

      if (priceDelta.gt(0)) {
        // Nothing about the booking changes until this is paid.
        const paymentIntent = await stripe.paymentIntents.create(
          {
            amount: toStripeAmount(priceDelta.toNumber(), currency),
            currency: currency.toLowerCase(),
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
            deltaPaymentIntentId: paymentIntent.id,
            expiresAt: new Date(Date.now() + EXPIRY_HOURS * HOUR),
          },
        );
        this.notifyApproved(bookingKind, citizenId, request, true);
        return { ...updated, deltaClientSecret: paymentIntent.client_secret };
      }

      const deltaRefundId = await refundBookingChange({
        target: changeOf(bookingKind, booking.id),
        payments: booking.payments,
        editRequestId: id,
        amount: priceDelta.neg(),
        currency,
        reason: "Booking edit request — price decreased",
      });
      await prisma.$transaction((tx) =>
        this.applyChange(tx, booking, request, { deltaRefundId }),
      );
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
    await this.afterApplied(booking, request);
    this.notifyApproved(bookingKind, citizenId, request, false);
    return (await BookingEditRequestRepo.findById(id))!;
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
    const unpaid = this.awaitsPayment(request);
    if (request.status !== BookingEditRequestStatus.pending && !unpaid)
      throw new Error("This edit request is no longer pending");

    if (unpaid) {
      // Cancelled at Stripe first: a payment that already went through is kept
      // and applied, not withdrawn from under the person who made it.
      try {
        await stripe.paymentIntents.cancel(request.deltaPaymentIntentId!);
      } catch {
        const pi = await stripe.paymentIntents.retrieve(
          request.deltaPaymentIntentId!,
        );
        if (pi.status !== "canceled") {
          throw new AppError(
            "This change is being paid for, so it can't be withdrawn.",
            409,
          );
        }
      }
    }
    const { count } = await prisma.bookingEditRequest.updateMany({
      where: { id, status: request.status, appliedAt: null },
      data: { status: BookingEditRequestStatus.withdrawn },
    });
    if (count === 0) throw new Error("This edit request is no longer pending");
    return (await BookingEditRequestRepo.findById(id))!;
  }

  private static awaitsPayment(request: BookingEditRequest) {
    return (
      request.status === BookingEditRequestStatus.approved &&
      !request.appliedAt &&
      !!request.deltaPaymentIntentId
    );
  }

  private static quoteOf(
    request: BookingEditRequest,
  ): BookingChangeQuote | null {
    return request.priceQuote as unknown as BookingChangeQuote | null;
  }

  /** The quote was made for the booking as it was; anything else needs a new one. */
  private static assertUnchanged(
    b: LoadedBooking,
    request: BookingEditRequest,
  ) {
    if (b.total.equals(request.currentTotalAmount)) return;
    throw new AppError(
      "The booking has changed since this was asked for. Ask for the change again.",
      409,
      "BOOKING_CHANGED",
    );
  }

  /**
   * Applies a change, once: takes the request, then moves the booking by
   * exactly what was quoted. The original purchase's rows, discount and fee
   * stay as they are; the booking's own columns stay the sum of its rows, which
   * is what a payout and a cancellation refund read.
   *
   * Throws when the booking was cancelled, completed or changed meanwhile.
   */
  private static async applyChange(
    tx: AppTransactionClient,
    b: LoadedBooking,
    request: BookingEditRequest,
    extra: Prisma.BookingEditRequestUncheckedUpdateManyInput = {},
  ): Promise<void> {
    const taken = await tx.bookingEditRequest.updateMany({
      where: { id: request.id, appliedAt: null },
      data: {
        ...extra,
        status: BookingEditRequestStatus.approved,
        appliedAt: new Date(),
      },
    });
    if (taken.count === 0) {
      throw new AppError("This change was already applied", 409);
    }

    const quote = this.quoteOf(request);
    const delta = request.priceDelta;
    let moved: Pick<
      ReturnType<typeof amountsOf>,
      "items" | "discount" | "platformFee"
    >;
    if (quote) {
      const lines: PriceLineTerms[] = quote.lines.map((l) => ({
        ...l,
        units: D(l.units),
        unitPrice: D(l.unitPrice),
        itemsAmount: D(l.itemsAmount),
        discountAmount: D(l.discountAmount),
        feePercent: D(l.feePercent),
        fixedFeeAmount: D(l.fixedFeeAmount),
        platformFeeAmount: D(l.platformFeeAmount),
        totalAmount: D(l.totalAmount),
        refundPercent: l.refundPercent == null ? null : D(l.refundPercent),
      }));
      if (lines.length > 0) {
        await tx.bookingPriceLine.createMany({
          data: lines.map((l) => ({
            ...l,
            ...changeOf(b.kind, b.id),
            editRequestId: request.id,
          })),
        });
      }
      moved = amountsOf(lines);
    } else {
      // Asked for before quotes were stored: the price it showed stands, and
      // the fee moves in the proportion this booking was charged at.
      const fee = b.total.gt(0)
        ? delta.mul(b.platformFee).div(b.total).toDecimalPlaces(2)
        : D(0);
      moved = { items: delta.minus(fee), discount: D(0), platformFee: fee };
    }

    const where = {
      id: b.id,
      status: { in: [...ACTIVE_STATUSES] },
      totalAmount: request.currentTotalAmount,
    };
    const amounts = {
      totalAmount: { increment: delta },
      platformFeeAmount: { increment: moved.platformFee },
      discountAmount: { increment: moved.discount },
    };
    const assertMoved = ({ count }: { count: number }) => {
      if (count > 0) return;
      throw new AppError(
        "The booking changed or closed before this could be applied.",
        409,
        "BOOKING_CHANGED",
      );
    };

    if (b.kind === "asset") {
      assertMoved(
        await tx.assetBooking.updateMany({
          where,
          data: {
            quantity: request.proposedQuantity ?? undefined,
            startDate: request.proposedStartDate ?? undefined,
            endDate: request.proposedEndDate ?? undefined,
            ...amounts,
          },
        }),
      );
      return;
    }
    if (b.kind === "service") {
      const to = this.proposedScope(b, request);
      assertMoved(
        await tx.serviceBooking.updateMany({
          where,
          data: {
            guestCount: request.proposedGuestCount ?? undefined,
            scheduledDate: request.proposedStartDate ?? undefined,
            endDate:
              to.endAt.getTime() === b.scope.endAt.getTime()
                ? undefined
                : to.endAt,
            ...amounts,
          },
        }),
      );
      return;
    }

    // A direct venue booking's Event exists 1:1 for it and repeats its dates,
    // guests and amounts; the venue is paid from its line's agreedPrice.
    const scope = {
      guestCount: request.proposedGuestCount ?? undefined,
      startAt: request.proposedStartDate ?? undefined,
      endAt: request.proposedEndDate ?? undefined,
    };
    assertMoved(
      await tx.booking.updateMany({
        where,
        data: { ...scope, totalAmount: { increment: delta } },
      }),
    );
    // Places may have been filled or opened since this was asked for.
    await BookingVisibilityRepo.fitToGuests(tx, b.id);
    await tx.event.update({
      where: { id: b.eventId! },
      data: {
        ...scope,
        ...amounts,
        itemsTotal: { increment: moved.items },
      },
    });
    await tx.eventVenueTransaction.update({
      where: { id: b.venueLineId! },
      data: { agreedPrice: { increment: moved.items.minus(moved.discount) } },
    });
  }

  private static async afterApplied(
    b: LoadedBooking,
    request: BookingEditRequest,
  ) {
    await bookingCache.invalidateAll();
    // A new start date: the guest list hears it too (api#588).
    if (b.kind === "booking" && request.proposedStartDate) {
      const event = await prisma.event.findUnique({
        where: { id: b.eventId! },
        select: { name: true },
      });
      await tellGuestsNewDate(
        b.id,
        event?.name ?? "your event",
        request.proposedStartDate,
      );
    }
    announceToUser(b.citizenId, "bookings");
    announceToUser(b.ownerId, "bookings");
    announceToAdmins("bookings");
  }

  /** The payment for a change, on the booking it belongs to. */
  private static async recordPayment(
    tx: AppTransactionClient,
    b: LoadedBooking,
    intent: string,
    amount: Prisma.Decimal,
    currency: string,
  ): Promise<{ id: string }> {
    const known = await tx.payment.findUnique({
      where: { providerReference: intent },
      select: { id: true },
    });
    if (known) return known;
    const paidAt = new Date();
    if (b.kind === "booking") {
      return PaymentRepo.createPayment(
        {
          bookingId: b.id,
          amount: amount.toNumber(),
          currency,
          method: "stripe",
          paymentType: "full",
          paymentStatus: PaymentStatus.paid,
          transactionId: intent,
          paidAt,
        },
        tx,
      );
    }
    return tx.payment.create({
      data: {
        ...(b.kind === "asset"
          ? { assetBookingId: b.id }
          : { serviceBookingId: b.id }),
        amount,
        method: "stripe",
        providerReference: intent,
        status: PaymentStatus.paid,
        paidAt,
      },
      select: { id: true },
    });
  }

  /**
   * The price difference was paid: applies the change and records the payment,
   * once, whoever gets here first (the app's confirm call, Stripe's webhook, or
   * the booking page opening again). A change that can no longer be made (the
   * booking was cancelled, the dates were taken) is refunded in full instead.
   */
  static async settlePayment(id: string): Promise<BookingEditRequest> {
    const request = await BookingEditRequestRepo.findById(id);
    if (!request) throw new AppError("Edit request not found", 404);
    if (request.appliedAt) return request;
    if (!request.deltaPaymentIntentId)
      throw new AppError("No payment is pending for this edit request", 409);

    const pi = await stripe.paymentIntents.retrieve(
      request.deltaPaymentIntentId,
    );
    if (pi.status !== "succeeded")
      throw new AppError(
        "Payment has not completed yet",
        409,
        "PAYMENT_NOT_COMPLETE",
      );
    const currency = this.quoteOf(request)?.currency ?? "PHP";
    if (
      pi.amount < toStripeAmount(request.priceDelta.toNumber(), currency) ||
      pi.currency.toUpperCase() !== currency
    ) {
      throw new AppError("This payment does not cover the change", 409);
    }

    const { booking } = await this.loadBookingAndOwner(request);
    try {
      if (
        request.status !== BookingEditRequestStatus.approved &&
        request.status !== BookingEditRequestStatus.expired
      ) {
        throw new AppError(`This change was already ${request.status}.`, 409);
      }
      await prisma.$transaction(async (tx) => {
        await this.assertFree(
          tx,
          booking,
          this.proposedScope(booking, request),
        );
        await this.applyChange(tx, booking, request);
        await this.recordPayment(
          tx,
          booking,
          pi.id,
          request.priceDelta,
          currency,
        );
      });
    } catch (e) {
      const now = await BookingEditRequestRepo.findById(id);
      if (now?.appliedAt) return now; // settled by another caller
      if (!(e instanceof AppError)) throw e;
      await this.refundUnapplied(booking, request, pi.id, currency);
      throw new AppError(
        `${e.message} Your payment for the change was refunded.`,
        409,
        "CHANGE_NOT_APPLIED",
      );
    }
    await this.afterApplied(booking, request);
    return (await BookingEditRequestRepo.findById(id))!;
  }

  /** Gives back what was paid for a change that couldn't be made. */
  private static async refundUnapplied(
    b: LoadedBooking,
    request: BookingEditRequest,
    intent: string,
    currency: string,
  ) {
    let reference: string | null = null;
    let status: RefundStatus = RefundStatus.failed;
    try {
      const sr = await stripe.refunds.create(
        { payment_intent: intent },
        { idempotencyKey: `booking-edit-undo-${request.id}` },
      );
      reference = sr.id;
      status =
        sr.status === "succeeded"
          ? RefundStatus.succeeded
          : RefundStatus.pending;
    } catch (e) {
      console.error(
        `[PAYMENT-ATTENTION] Refund of change ${request.id} failed`,
        e,
      );
    }
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking-change-undo:${request.id}`}))`;
      const payment = await this.recordPayment(
        tx,
        b,
        intent,
        request.priceDelta,
        currency,
      );
      const done = await tx.refund.findFirst({
        where: { editRequestId: request.id },
        select: { id: true },
      });
      if (!done) {
        await tx.refund.create({
          data: {
            ...changeOf(b.kind, b.id),
            paymentId: payment.id,
            editRequestId: request.id,
            amount: request.priceDelta,
            providerReference: reference,
            status,
            reason: "Booking change not applied — payment refunded",
          },
        });
      }
      await tx.bookingEditRequest.updateMany({
        where: { id: request.id, ...OPEN_CHANGE },
        data: { status: BookingEditRequestStatus.expired },
      });
    });
    await bookingCache.invalidateAll();
    announceToUser(b.citizenId, "bookings");
    announceToAdmins("bookings");
  }

  static async confirmDeltaPayment(id: string, requesterId: string) {
    const request = await BookingEditRequestRepo.findById(id);
    if (!request) throw new Error("Edit request not found");
    const { citizenId } = await this.loadBookingAndOwner(request);
    if (citizenId !== requesterId) throw new Error("Unauthorized");
    return this.settlePayment(id);
  }

  static async getForBooking(
    bookingKind: BookingKind,
    bookingId: string,
    viewerId: string,
    canReadAll = false,
  ) {
    const latest = await BookingEditRequestRepo.findLatestForBooking(
      bookingKind,
      bookingId,
    );
    if (!latest) return null;

    // Only the booking's two sides (and admins who can read every booking)
    // see its edit request. Anyone else gets the same answer as "none", so a
    // booking id reveals nothing, and their lookup can't expire it (api#681).
    const { ownerId, citizenId } = await this.loadBookingAndOwner(latest);
    if (viewerId !== ownerId && viewerId !== citizenId && !canReadAll) {
      return null;
    }

    let request = latest;
    let deltaClientSecret: string | null = null;
    try {
      request = await this.closeIfLapsed(latest);
      // The provider's `approve` response carries the payment's client_secret,
      // but the citizen is who pays it. If Stripe already has the money (the
      // tab closed before the app could confirm), the change is applied now.
      if (viewerId === citizenId && this.awaitsPayment(request)) {
        const pi = await stripe.paymentIntents.retrieve(
          request.deltaPaymentIntentId!,
        );
        if (pi.status === "succeeded") {
          request = await this.settlePayment(request.id);
        } else {
          deltaClientSecret = pi.client_secret;
        }
      }
    } catch (e) {
      console.error("Failed to settle or read a change's payment", e);
      request = (await BookingEditRequestRepo.findById(latest.id)) ?? latest;
    }

    const isPending = request.status === BookingEditRequestStatus.pending;
    return {
      ...request,
      deltaClientSecret,
      canApprove: isPending && viewerId === ownerId,
      canDecline: isPending && viewerId === ownerId,
      canWithdraw:
        (isPending || this.awaitsPayment(request)) && viewerId === citizenId,
    };
  }

  /**
   * Everything a booking was bought, changed, paid and refunded at, in order,
   * for its citizen, its provider and admins (api#851). What the provider is
   * paid is shown to the provider and admins only.
   */
  static async breakdown(
    kind: BookingKind,
    bookingId: string,
    viewerId: string,
    canReadAll = false,
  ) {
    const b = await this.load(kind, bookingId);
    const isOwner = viewerId === b.ownerId;
    if (!isOwner && viewerId !== b.citizenId && !canReadAll) {
      throw new Error("Booking not found");
    }
    const [stored, changes, payments, refunds] = await Promise.all([
      this.storedLines(kind, bookingId),
      prisma.bookingEditRequest.findMany({
        where: { ...changeOf(kind, bookingId), appliedAt: { not: null } },
        orderBy: { appliedAt: "asc" },
        select: {
          id: true,
          appliedAt: true,
          priceDelta: true,
          deltaPaymentIntentId: true,
        },
      }),
      kind === "booking"
        ? PaymentRepo.getBookingPayments(bookingId)
        : prisma.payment.findMany({
            where:
              kind === "asset"
                ? { assetBookingId: bookingId }
                : { serviceBookingId: bookingId },
            orderBy: { createdAt: "desc" },
          }),
      prisma.refund.findMany({
        where: changeOf(kind, bookingId),
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          amount: true,
          status: true,
          reason: true,
          editRequestId: true,
          createdAt: true,
        },
      }),
    ]);
    const changeByIntent = new Map(
      changes.flatMap((c) =>
        c.deltaPaymentIntentId ? [[c.deltaPaymentIntentId, c.id]] : [],
      ),
    );
    return {
      bookingKind: kind,
      bookingId,
      totals: {
        itemsAmount: b.total.minus(b.platformFee).plus(b.discount),
        discountAmount: b.discount,
        platformFeeAmount: b.platformFee,
        totalAmount: b.total,
      },
      lines: stored.length > 0 ? stored : this.linesFromTotals(b),
      changes: changes.map((c) => ({
        id: c.id,
        appliedAt: c.appliedAt,
        priceDelta: c.priceDelta,
      })),
      payments: payments
        .map((p) => ({
          id: p.id,
          amount: p.amount,
          status: p.status,
          paidAt: p.paidAt,
          editRequestId: changeByIntent.get(p.providerReference ?? "") ?? null,
        }))
        .reverse(),
      refunds,
      ...((isOwner || canReadAll) && { payout: await this.payoutOf(b) }),
    };
  }

  private static async payoutOf(b: LoadedBooking) {
    const { default: PayoutSvc } = await import("../payout/payout.service");
    const providerFunded = await PayoutSvc.isProviderFundedDiscount(
      b.voucherId,
    );
    const net = b.total.minus(b.platformFee);
    return {
      /** Before any revenue share the provider agreed with investors. */
      providerAmount: providerFunded ? net : net.plus(b.discount),
      payouts: await prisma.payout.findMany({
        where: { sourceId: b.venueLineId ?? b.id, providerId: b.ownerId },
        select: { id: true, payoutAmount: true, status: true, paidAt: true },
      }),
    };
  }
}
