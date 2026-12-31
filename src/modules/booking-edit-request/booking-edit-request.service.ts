import Stripe from "stripe";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import {
  BookingEditRequest,
  BookingEditRequestStatus,
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import BookingEditRequestRepo from "./booking-edit-request.repository";
import { changeOf, OPEN_CHANGE, type BookingKind } from "./open-changes";
import {
  amountsOf,
  billedPeriods,
  originalPriceLines,
  priceBookingChange,
  purchaseBalances,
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
  queueChangeRefund,
  type RefundablePayment,
} from "../refund/item-booking-refund";
import { queueRefund, sendRefund, sendRefunds } from "../refund/refund-outbox";
import RefundSvc from "../refund/refund.service";
import { RESCHEDULE_MIN_LEAD_HOURS } from "../event-transaction/event-reschedule.service";
import PricingSvc from "../pricing/pricing.service";
import { PRICE_CHANGED } from "../pricing/price-quote";
import { billedQuantity } from "../../utils/pricing";
import {
  readSessions,
  sessionSpan,
  type ServiceSession,
} from "../service-booking/service-sessions";
import { STRIPE_SECRET_KEY } from "../../config";
import { AppError } from "../../utils/errors";
import { bookingCache } from "../../utils/cache-namespaces";
import { currencyForCountry, toStripeAmount } from "../../utils/currency";
import NotificationService from "../notifications/user-notification.service";
import SavedCardsSvc from "../payment/saved-cards.service";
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
/**
 * How long the provider has to answer, and the citizen then has to pay, unless
 * the booking's own cutoff comes first (`answerBy`).
 */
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
  /** A service booking's sessions after the change, all of them (api#910). */
  proposedSessions?: { startAt: string; endAt: string }[];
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
    /** Fixed when the change was asked for: a late answer never moves it. */
    refundPercent: number;
    /** The policy rule it came from. */
    refundReason?: string;
    totalAmount: number;
  };
  /** added - removed: paid when positive, refunded when negative. */
  priceDelta: number;
  newTotal: number;
  paymentRequired: boolean;
  /** A service booking's sessions after the change, in time order (api#910). */
  sessions?: { startAt: string; endAt: string }[];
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
  feePolicyId: string | null;
  voucherId: string | null;
  payments: RefundablePayment[];
  policySnapshot: Prisma.JsonValue | null;
  policy: Parameters<typeof RefundSvc.computeRefund>[1];
  /** Venue bookings: the event and Supplier line that mirror it. */
  eventId: string | null;
  venueLineId: string | null;
  /**
   * Service bookings: whether its sessions are stored as rows (api#857). One
   * made before them has none, and its span is what it reserves.
   */
  hasSessionRows: boolean;
}

const sameSession = (a: ServiceSession, b: ServiceSession) =>
  a.startAt.getTime() === b.startAt.getTime() &&
  a.endAt.getTime() === b.endAt.getTime();

/** api#910: the sessions a change takes away, and the ones it adds. */
function sessionDiff(from: ServiceSession[], to: ServiceSession[]) {
  return {
    removed: from.filter((s) => !to.some((t) => sameSession(s, t))),
    added: to.filter((t) => !from.some((s) => sameSession(s, t))),
  };
}

/** The sessions a change request stored, or null when it keeps them. */
function storedSessions(v: Prisma.JsonValue | null): ServiceSession[] | null {
  if (!Array.isArray(v)) return null;
  return (v as { startAt: string; endAt: string }[]).map((x) => ({
    startAt: new Date(x.startAt),
    endAt: new Date(x.endAt),
  }));
}

const isoSessions = (sessions: ServiceSession[]) =>
  sessions.map((x) => ({
    startAt: x.startAt.toISOString(),
    endAt: x.endAt.toISOString(),
  }));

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
  /**
   * The booking an edit request is about. Given a `viewer`, someone who is
   * neither its citizen, its provider nor an admin gets the same error as a
   * missing booking, before any other check, so these routes can't confirm
   * that an id exists (api#899).
   */
  private static async load(
    kind: BookingKind,
    id: string,
    viewer?: { userId: string; canReadAll?: boolean },
  ): Promise<LoadedBooking> {
    const hidden = (citizenId: string, ownerIds: (string | null)[]) =>
      !!viewer &&
      !viewer.canReadAll &&
      citizenId !== viewer.userId &&
      !ownerIds.includes(viewer.userId);
    if (kind === "asset") {
      const b = await AssetBookingRepo.findById(id);
      if (!b || hidden(b.userId, [b.asset.ownerId])) {
        throw new Error("Asset booking not found");
      }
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
        feePolicyId: b.feePolicyId,
        voucherId: b.voucherId,
        payments: await itemPayments("asset", b),
        policySnapshot: b.cancellationPolicySnapshot,
        policy: b.asset.cancellationPolicy ?? null,
        eventId: null,
        venueLineId: null,
        hasSessionRows: false,
      };
    }

    if (kind === "service") {
      const b = await ServiceBookingRepo.findById(id);
      if (!b || hidden(b.userId, [b.service.ownerId])) {
        throw new Error("Service booking not found");
      }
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
          // api#910: priced by its sessions; one made before them is its span.
          sessions:
            b.sessions.length > 0
              ? b.sessions
              : [
                  {
                    startAt: b.scheduledDate,
                    endAt: b.endDate ?? b.scheduledDate,
                  },
                ],
        },
        offer: { price: b.service.price, billingRate: b.service.billingRate },
        offerCurrency: b.service.currency,
        stock: null,
        category: b.service.category,
        location: b.location,
        total: b.totalAmount,
        discount: b.discountAmount,
        platformFee: b.platformFeeAmount,
        feePolicyId: b.feePolicyId,
        voucherId: b.voucherId,
        payments: await itemPayments("service", b),
        policySnapshot: b.cancellationPolicySnapshot,
        policy: b.service.cancellationPolicy ?? null,
        eventId: null,
        venueLineId: null,
        hasSessionRows: b.sessions.length > 0,
      };
    }

    const b = await BookingRepo.findById(id);
    if (
      !b ||
      hidden(
        b.userId,
        (b.venueTransactions ?? []).map((t) => t.providerId),
      )
    ) {
      throw new Error("Booking not found");
    }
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
      feePolicyId: b.event.feePolicyId ?? null,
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
      hasSessionRows: false,
    };
  }

  private static kindOf(request: BookingEditRequest): [BookingKind, string] {
    if (request.bookingId) return ["booking", request.bookingId];
    if (request.assetBookingId) return ["asset", request.assetBookingId];
    return ["service", request.serviceBookingId!];
  }

  /**
   * The fee on what a change adds: today's rate under the policy the booking
   * was made with, so an older booking never moves to the one service fee.
   */
  private static async feeNow(
    b: LoadedBooking,
  ): Promise<{ percent: number; fixed: number }> {
    let hasLowerFees = false;
    if (b.kind !== "booking") {
      const { default: PassportSvc } =
        await import("../passport/passport.service");
      const perk = b.kind === "asset" ? "lower_fees" : "service_lower_fees";
      hasLowerFees = await PassportSvc.hasPerk(b.ownerId, perk);
    }
    const { percent, fixed } = await PricingSvc.directBookingFee({
      scope: b.kind === "booking" ? "venue" : b.kind,
      category: b.category,
      hasLowerFees,
      bookedUnder: b.feePolicyId,
    });
    return { percent, fixed };
  }

  /**
   * Rows for a booking made before api#851, worked out from its own stored
   * totals, so a change to it can be priced. Only the totals are what was
   * charged. The unit price, the fee's percentage and fixed part and the split
   * of extra guests were never recorded: they are worked out with today's
   * listing and fee where those reproduce the totals, otherwise as averages.
   * Always `estimated`, and never shown as history (`shownLines`).
   */
  private static linesFromTotals(
    b: LoadedBooking,
    feeNow: { percent: number; fixed: number },
  ): PriceLineTerms[] {
    const priced = pricedAs(b.kind);
    const net = b.total.minus(b.platformFee);
    const items = net.plus(b.discount);
    const units =
      billedPeriods(priced, b.offer.billingRate, b.scope) *
      billedQuantity(b.offer.billingRate, b.scope.quantity);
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
    // Today's fee rule when it comes to what was charged. Otherwise a
    // percentage, or a fixed fee when it is more than the price itself.
    const sameFee = net
      .mul(feeNow.percent)
      .div(100)
      .plus(feeNow.fixed)
      .toDecimalPlaces(2)
      .equals(b.platformFee);
    const average = net.gt(0) ? b.platformFee.div(net).mul(100) : D(0);
    const isFixed = net.lte(0) || average.gt(100);
    const fee = sameFee
      ? { feePercent: feeNow.percent, fixedFee: feeNow.fixed }
      : isFixed
        ? { feePercent: 0, fixedFee: b.platformFee }
        : { feePercent: average.toDecimalPlaces(4), fixedFee: 0 };
    return originalPriceLines({
      itemsTotal: items,
      discountAmount: b.discount,
      platformFeeAmount: b.platformFee,
      totalAmount: b.total,
      ...fee,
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
      estimated: true,
    });
  }

  private static storedLines(kind: BookingKind, id: string) {
    return prisma.bookingPriceLine.findMany({
      where: changeOf(kind, id),
      orderBy: { createdAt: "asc" },
    });
  }

  /**
   * A booking's price rows, worked out for one made before they existed. Those
   * have fixed ids, so two people asking at once write them once.
   */
  private static async linesOf(
    b: LoadedBooking,
    feeNow?: { percent: number; fixed: number },
  ): Promise<StoredPriceLine[]> {
    const stored = await this.storedLines(b.kind, b.id);
    if (stored.length > 0) return stored;
    return this.linesFromTotals(b, feeNow ?? (await this.feeNow(b))).map(
      (l) => ({ ...l, id: `${b.id}:${l.item}`, createdAt: new Date() }),
    );
  }

  /**
   * When a change must be answered, and then paid: 48 hours, or the booking's
   * own cutoff if that is sooner. The cutoff is its start, today's or the new
   * one, since a booking is paid for before it starts; one that is under way can
   * be extended until it ends. Refuses a change asked for after it.
   */
  private static answerBy(b: LoadedBooking, proposed: BookedScope): Date {
    const now = Date.now();
    const started = b.scope.startAt.getTime() <= now;
    const cutoff = started
      ? b.scope.endAt.getTime()
      : Math.min(b.scope.startAt.getTime(), proposed.startAt.getTime());
    if (cutoff <= now) {
      throw new AppError(
        started
          ? "This booking is over, so it can't be changed."
          : "A booking can't be moved into the past.",
        409,
        "CHANGE_TOO_LATE",
      );
    }
    return new Date(Math.min(now + EXPIRY_HOURS * HOUR, cutoff));
  }

  /**
   * Moving a booking to other dates follows the platform's date-change rule:
   * the same notice as a package's event, before both starts. Dropping days
   * from the front only gives some back, which the cancellation policy covers.
   */
  private static assertCanMove(b: LoadedBooking, proposed: BookedScope) {
    const current = b.scope.sessions;
    if (
      current &&
      proposed.sessions &&
      (current.length > 1 || proposed.sessions.length > 1)
    ) {
      this.assertCanMoveSessions(current, proposed.sessions);
      return;
    }
    const { startAt, endAt } = b.scope;
    if (proposed.startAt.getTime() === startAt.getTime()) return;
    if (startAt.getTime() <= Date.now()) {
      throw new AppError(
        "This booking has started, so its start can't be moved.",
        409,
        "CHANGE_TOO_LATE",
      );
    }
    if (proposed.startAt > startAt && proposed.endAt <= endAt) return;
    const earliest = Date.now() + RESCHEDULE_MIN_LEAD_HOURS * HOUR;
    if (Math.min(startAt.getTime(), proposed.startAt.getTime()) < earliest) {
      throw new AppError(
        `A date change needs at least ${RESCHEDULE_MIN_LEAD_HOURS} hours' notice, before both the current and the new start.`,
        409,
        "RESCHEDULE_NOTICE",
      );
    }
  }

  /**
   * api#910: the same rule, session by session. A session that has started
   * stays as it is. Moving or adding one needs the notice before both its old
   * and its new start; removing one only gives some back, which the
   * cancellation policy covers.
   */
  private static assertCanMoveSessions(
    from: ServiceSession[],
    to: ServiceSession[],
  ) {
    const diff = sessionDiff(from, to);
    // A session cut short keeps its start: a reduction, as on a one-session
    // booking, which needs no notice and may be under way.
    const shortened = (a: ServiceSession, r: ServiceSession) =>
      a.startAt.getTime() === r.startAt.getTime() && a.endAt <= r.endAt;
    const removed = diff.removed.filter(
      (r) => !diff.added.some((a) => shortened(a, r)),
    );
    const added = diff.added.filter(
      (a) => !diff.removed.some((r) => shortened(a, r)),
    );
    const now = Date.now();
    if (removed.some((x) => x.startAt.getTime() <= now)) {
      throw new AppError(
        "A session that has started can't be moved or removed.",
        409,
        "CHANGE_TOO_LATE",
      );
    }
    if (added.length === 0) return;
    const earliest = now + RESCHEDULE_MIN_LEAD_HOURS * HOUR;
    const starts = [...added, ...removed].map((x) => x.startAt.getTime());
    if (Math.min(...starts) < earliest) {
      throw new AppError(
        `Moving or adding a session needs at least ${RESCHEDULE_MIN_LEAD_HOURS} hours' notice, before both its current and its new start.`,
        409,
        "RESCHEDULE_NOTICE",
      );
    }
  }

  /**
   * api#910: the sessions a change takes time off, each with what the policy
   * gives back from its own start, weighted by the time it gives up. A session
   * cut short gives up its end. Only for a booking changed session by session.
   */
  private static sessionRefunds(
    b: LoadedBooking,
    proposed: BookedScope,
    policy: Parameters<typeof RefundSvc.computeRefund>[1],
  ): { weight: number; refundPercent: number }[] | undefined {
    const current = b.scope.sessions;
    if (
      b.kind !== "service" ||
      !current ||
      !proposed.sessions ||
      (current.length < 2 && proposed.sessions.length < 2)
    ) {
      return undefined;
    }
    const { removed, added } = sessionDiff(current, proposed.sessions);
    return removed.map((r) => {
      const kept = added.find(
        (a) =>
          a.startAt.getTime() === r.startAt.getTime() && a.endAt <= r.endAt,
      );
      return {
        // The whole session, or the end it gives up when cut short.
        weight: r.endAt.getTime() - (kept ? kept.endAt : r.startAt).getTime(),
        refundPercent: RefundSvc.computeRefund(r.startAt, policy).refundPercent,
      };
    });
  }

  /**
   * What a booking would be after a change. A service booking's sessions come
   * along: the ones asked for, or else its one session (or older span), which
   * moves with the booking's dates (api#910).
   */
  private static scopeFor(
    b: LoadedBooking,
    change: {
      startAt: Date | null;
      endAt: Date | null;
      quantity: number | null;
      guestCount: number | null;
      sessions: ServiceSession[] | null;
    },
  ): BookedScope {
    const quantity =
      b.kind === "asset"
        ? (change.quantity ?? b.scope.quantity)
        : b.scope.quantity;
    const guestCount = change.guestCount ?? b.scope.guestCount;
    if (change.sessions) {
      return {
        ...sessionSpan(change.sessions),
        quantity,
        guestCount,
        sessions: change.sessions,
      };
    }
    const startAt = change.startAt ?? b.scope.startAt;
    const endAt = endOf(b, startAt, change.endAt);
    const moved =
      startAt.getTime() !== b.scope.startAt.getTime() ||
      endAt.getTime() !== b.scope.endAt.getTime();
    return {
      startAt,
      endAt,
      quantity,
      guestCount,
      sessions:
        b.scope.sessions && (moved ? [{ startAt, endAt }] : b.scope.sessions),
    };
  }

  /** The checks and the price of a change, the same for a preview and a request. */
  private static async priceChange(input: ChangeInput) {
    const { bookingKind: kind, proposedGuestCount } = input;
    const b = await this.load(kind, input.bookingId, {
      userId: input.requestedById,
    });
    if (b.citizenId !== input.requestedById) throw new Error("Unauthorized");
    if (!isActive(b.status))
      throw new Error("This booking can no longer be edited");
    const datesGiven = !!(input.proposedStartDate || input.proposedEndDate);
    if (input.proposedSessions) {
      if (kind !== "service") {
        throw new AppError(
          "Only a service booking has sessions to change.",
          400,
          "INVALID_SESSIONS",
        );
      }
      if (datesGiven) {
        throw new AppError(
          "Send the new sessions, or a new start and end, not both.",
          400,
          "INVALID_SESSIONS",
        );
      }
    }
    // api#857: one start and end would charge a booking of separate sessions
    // for the gaps between them, so it changes session by session (api#910).
    if (
      kind === "service" &&
      datesGiven &&
      (b.scope.sessions?.length ?? 0) > 1
    ) {
      throw new AppError(
        "This booking has separate sessions. Choose which sessions to move, add or remove.",
        409,
        "SESSIONS_CHANGE_UNSUPPORTED",
      );
    }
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

    const proposed = this.scopeFor(b, {
      startAt: input.proposedStartDate
        ? new Date(input.proposedStartDate)
        : null,
      endAt: input.proposedEndDate ? new Date(input.proposedEndDate) : null,
      quantity: input.proposedQuantity ?? null,
      guestCount: proposedGuestCount ?? null,
      sessions: input.proposedSessions
        ? readSessions({ sessions: input.proposedSessions })
        : null,
    });
    if (b.stock !== null && proposed.quantity > b.stock)
      throw new Error(`Only ${b.stock} unit(s) available`);

    const expiresAt = this.answerBy(b, proposed);
    this.assertCanMove(b, proposed);

    const policy = agreedPolicy(b.policySnapshot, b.policy);
    const booked = RefundSvc.computeRefund(b.scope.startAt, policy);
    const refundParts = this.sessionRefunds(b, proposed, policy);
    // Each removed session is given back under the policy from its own start;
    // the quote shows their average, by the time each gives up.
    const weights = refundParts?.reduce((sum, p) => sum + p.weight, 0) ?? 0;
    const { refundPercent, reason: refundReason } =
      refundParts && weights > 0
        ? {
            refundPercent: Number(
              (
                refundParts.reduce(
                  (sum, p) => sum + p.refundPercent * p.weight,
                  0,
                ) / weights
              ).toFixed(2),
            ),
            reason:
              "Each session taken off is refunded under the cancellation policy from its own start.",
          }
        : booked;
    const fee = await this.feeNow(b);
    const lines = await this.linesOf(b, fee);
    const priced = priceBookingChange({
      kind: pricedAs(kind),
      lines,
      current: b.scope,
      proposed,
      offer: b.offer,
      feePercent: fee.percent,
      refundPercent: booked.refundPercent,
      refundParts,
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
        refundReason,
        totalAmount: n(removed.total.neg()),
      },
      priceDelta: n(priced.delta),
      newTotal: n(b.total.plus(priced.delta)),
      paymentRequired: priced.delta.gt(0),
      ...(kind === "service" &&
        (b.hasSessionRows || input.proposedSessions) &&
        proposed.sessions && { sessions: isoSessions(proposed.sessions) }),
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
    return { b, quote, delta: priced.delta, lines, expiresAt, proposed };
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
    const current = b.scope.sessions;
    if (b.kind === "service" && current && proposed.sessions) {
      // api#910: each new session on its own, never the gaps. Shortening a
      // session needs nothing free, as below.
      const needed = sessionDiff(current, proposed.sessions).added.filter(
        (a) =>
          !current.some((s) => s.startAt <= a.startAt && a.endAt <= s.endAt),
      );
      if (needed.length === 0) return;
      await AvailabilitySvc.reserve(
        tx,
        needed.map((x) => ({
          kind: "service" as const,
          itemId: b.listingId,
          dateRange: { start: x.startAt, end: x.endAt },
          location: b.location,
          excludeItemBookingId: b.id,
        })),
      );
      return;
    }
    const inside =
      proposed.startAt >= b.scope.startAt && proposed.endAt <= b.scope.endAt;
    if (inside && proposed.quantity <= b.scope.quantity) return;
    const item = {
      itemId: b.listingId,
      dateRange: { start: proposed.startAt, end: proposed.endAt },
    };
    if (b.kind === "booking") {
      // The booking before its venue, as checkout takes them (api#930).
      await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${b.id} FOR UPDATE`;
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
    return this.scopeFor(b, {
      startAt: request.proposedStartDate,
      endAt: request.proposedEndDate,
      quantity: request.proposedQuantity,
      guestCount: request.proposedGuestCount,
      sessions: storedSessions(request.proposedSessions),
    });
  }

  /** What a change would cost, before it is asked for. */
  static async preview(input: ChangeInput): Promise<BookingChangeQuote> {
    return (await this.priceChange(input)).quote;
  }

  static async create(input: CreateInput) {
    const { bookingKind, bookingId, requestedById, reason } = input;
    const { b, quote, delta, lines, expiresAt, proposed } =
      await this.priceChange(input);
    const sessions = input.proposedSessions ? proposed.sessions! : null;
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
      // Kept from here on for a booking made before the rows existed: the
      // change's own rows point at them.
      await tx.bookingPriceLine.createMany({
        data: lines
          .filter((l) => l.id.includes(":"))
          .map((l) => ({
            ...l,
            ...changeOf(bookingKind, bookingId),
          })),
        skipDuplicates: true,
      });
      return tx.bookingEditRequest.create({
        data: {
          ...changeOf(bookingKind, bookingId),
          requestedById,
          proposedQuantity:
            bookingKind === "asset" ? (input.proposedQuantity ?? null) : null,
          proposedGuestCount:
            bookingKind === "asset" ? null : (input.proposedGuestCount ?? null),
          // With sessions, the dates are their span, for whoever reads only those.
          proposedStartDate: sessions
            ? proposed.startAt
            : input.proposedStartDate
              ? new Date(input.proposedStartDate)
              : null,
          proposedEndDate: sessions
            ? proposed.endAt
            : input.proposedEndDate
              ? new Date(input.proposedEndDate)
              : null,
          ...(sessions && { proposedSessions: isoSessions(sessions) }),
          currentTotalAmount: b.total,
          proposedTotalAmount: b.total.plus(delta),
          priceDelta: delta,
          priceQuote: quote as unknown as Prisma.InputJsonValue,
          reason,
          expiresAt,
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
        request.status === BookingEditRequestStatus.approved) &&
      request.expiresAt.getTime() < Date.now()
    );
  }

  /**
   * Ends a request nobody answered, or an approved one nobody paid for, in time.
   * Its payment is cancelled at Stripe first, so it can't be paid afterwards;
   * one that was paid just before is applied instead. The booking stays as it is.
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
    const { count } = await prisma.bookingEditRequest.updateMany({
      where: { id: request.id, status: request.status, appliedAt: null },
      data: { status: BookingEditRequestStatus.expired },
    });
    if (count > 0) this.notifyExpired(request);
    return (await BookingEditRequestRepo.findById(request.id))!;
  }

  private static notifyExpired(request: BookingEditRequest) {
    const [bookingKind, bookingId] = this.kindOf(request);
    announceToUser(request.requestedById, "bookings");
    NotificationService.create({
      userId: request.requestedById,
      type: "booking_edit_expired",
      title: "Your booking change ended",
      message:
        request.status === BookingEditRequestStatus.approved
          ? "The price difference wasn't paid in time, so the change wasn't made. Your booking stays as it was."
          : "The provider didn't answer in time, so the change wasn't made. Your booking stays as it was.",
      metadata: { link: this.fulfillmentLink(bookingKind, bookingId) },
    }).catch((e) => console.error("Failed to notify of an ended change", e));
  }

  /** Ends every change whose time ran out. See booking-change-sweep.job.ts. */
  static async sweepLapsed(): Promise<number> {
    const lapsed = await prisma.bookingEditRequest.findMany({
      where: { ...OPEN_CHANGE, expiresAt: { lt: new Date() } },
      orderBy: { expiresAt: "asc" },
      take: 100,
    });
    for (const request of lapsed) {
      await this.closeIfLapsed(request).catch((e) =>
        console.error(`Couldn't end booking change ${request.id}`, e),
      );
    }
    return lapsed.length;
  }

  static async approve(id: string, respondedById: string) {
    const request = await BookingEditRequestRepo.findById(id);
    if (!request) throw new Error("Edit request not found");

    const { bookingKind, booking, ownerId, citizenId } =
      await this.loadBookingAndOwner(request);
    if (ownerId !== respondedById) {
      // Neither side of the booking: the same answer as a missing request
      // (api#899).
      throw new Error(
        citizenId === respondedById ? "Unauthorized" : "Edit request not found",
      );
    }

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

    const proposed = this.proposedScope(booking, request);
    const { priceDelta } = request;
    const currency = this.quoteOf(request)?.currency ?? "PHP";
    const answer = {
      status: BookingEditRequestStatus.approved,
      respondedById,
      respondedAt: new Date(),
    };
    const pending = { id, status: BookingEditRequestStatus.pending };

    if (priceDelta.gt(0)) {
      // The slot may have filled since the citizen submitted this request.
      await prisma.$transaction((tx) => this.assertFree(tx, booking, proposed));
      const expiresAt = this.answerBy(booking, proposed);
      // Nothing about the booking changes until this is paid. Two approvals at
      // once get the same payment, by its key, and one of them wins below.
      // The citizen pays it, so it is made for their Stripe customer: they can
      // save the card or pay with a saved one (api#879).
      const customer = await SavedCardsSvc.customerFor(citizenId);
      const paymentIntent = await stripe.paymentIntents.create(
        {
          amount: toStripeAmount(priceDelta.toNumber(), currency),
          currency: currency.toLowerCase(),
          metadata: { bookingEditRequestId: id },
          description: "Booking change — price difference",
          automatic_payment_methods: { enabled: true },
          ...(customer ? { customer } : {}),
        },
        { idempotencyKey: `booking-edit-delta-${id}` },
      );
      const { count } = await prisma.bookingEditRequest.updateMany({
        where: pending,
        data: { ...answer, deltaPaymentIntentId: paymentIntent.id, expiresAt },
      });
      const updated = (await BookingEditRequestRepo.findById(id))!;
      if (count === 0) {
        if (updated.deltaPaymentIntentId !== paymentIntent.id) {
          await stripe.paymentIntents
            .cancel(paymentIntent.id)
            .catch((e) =>
              console.error(`Couldn't cancel the payment of ${id}`, e),
            );
        }
        throw new Error("This edit request is no longer pending");
      }
      this.notifyApproved(bookingKind, citizenId, request, true);
      return { ...updated, deltaClientSecret: paymentIntent.client_secret };
    }

    // The answer, the change and the refund it owes are one transaction, so a
    // cancellation at the same moment comes wholly before or after it, and a
    // second approval finds nothing to approve (api#787). Money moves only once
    // that has committed, and is sent again by the refund sweep if it doesn't.
    const owed = await prisma.$transaction(async (tx) => {
      const { count } = await tx.bookingEditRequest.updateMany({
        where: pending,
        data: answer,
      });
      if (count === 0)
        throw new Error("This edit request is no longer pending");
      await this.assertFree(tx, booking, proposed);
      await this.applyChange(tx, booking, request);
      return queueChangeRefund(tx, {
        target: changeOf(bookingKind, booking.id),
        payments: booking.payments,
        editRequestId: id,
        amount: priceDelta.neg(),
        currency,
        reason: "Booking edit request — price decreased",
      });
    });
    const [refund] = await sendRefunds(owed);
    if (refund?.providerReference) {
      await prisma.bookingEditRequest.update({
        where: { id },
        data: { deltaRefundId: refund.providerReference },
      });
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
    if (ownerId !== respondedById) {
      // Neither side of the booking: the same answer as a missing request
      // (api#899).
      throw new Error(
        citizenId === respondedById ? "Unauthorized" : "Edit request not found",
      );
    }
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
    const { citizenId, ownerId } = await this.loadBookingAndOwner(request);
    if (citizenId !== requesterId) {
      // Neither side of the booking: the same answer as a missing request
      // (api#899).
      throw new Error(
        ownerId === requesterId ? "Unauthorized" : "Edit request not found",
      );
    }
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
  ): Promise<void> {
    // The booking before its line, the order a cancellation takes them in
    // (BookingRepo.claimPaidCancellation), so the two can't deadlock.
    if (b.kind === "booking") {
      await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${b.id} FOR UPDATE`;
    }
    const taken = await tx.bookingEditRequest.updateMany({
      where: { id: request.id, appliedAt: null },
      data: {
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
            scheduledDate:
              to.startAt.getTime() === b.scope.startAt.getTime()
                ? undefined
                : to.startAt,
            endDate:
              to.endAt.getTime() === b.scope.endAt.getTime()
                ? undefined
                : to.endAt,
            ...amounts,
          },
        }),
      );
      // api#857/#910: the sessions change with the span. One made before
      // session rows keeps none unless the change names its sessions.
      const from = b.scope.sessions ?? [];
      const sessions =
        b.hasSessionRows || request.proposedSessions != null
          ? to.sessions
          : null;
      if (sessions) {
        const { removed, added } = sessionDiff(from, sessions);
        if (removed.length > 0 || added.length > 0) {
          await tx.serviceBookingSession.deleteMany({
            where: { bookingId: b.id },
          });
          await tx.serviceBookingSession.createMany({
            data: sessions.map((x, position) => ({
              bookingId: b.id,
              position,
              startAt: x.startAt,
              endAt: x.endAt,
            })),
          });
        }
      }
      return;
    }

    // A direct venue booking's Event exists 1:1 for it and repeats its dates,
    // guests and amounts; the venue is paid from its line's agreedPrice.
    const scope = {
      guestCount: request.proposedGuestCount ?? undefined,
      startAt: request.proposedStartDate ?? undefined,
      endAt: request.proposedEndDate ?? undefined,
    };
    await tx.eventVenueTransaction.update({
      where: { id: b.venueLineId! },
      data: { agreedPrice: { increment: moved.items.minus(moved.discount) } },
    });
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
        // Its payment was given back already: a repeated event from Stripe must
        // not make the change for free.
        await this.lockSettling(tx, id);
        const undone = await tx.refund.findFirst({
          where: { editRequestId: id },
          select: { id: true },
        });
        if (undone) throw new AppError("This change was not made.", 409);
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

  /** One settling of a change's payment at a time: it is applied or given back. */
  private static async lockSettling(tx: AppTransactionClient, id: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking-change-settle:${id}`}))`;
  }

  /** Gives back what was paid for a change that couldn't be made. */
  private static async refundUnapplied(
    b: LoadedBooking,
    request: BookingEditRequest,
    intent: string,
    currency: string,
  ) {
    const refund = await prisma.$transaction(async (tx) => {
      await this.lockSettling(tx, request.id);
      const payment = await this.recordPayment(
        tx,
        b,
        intent,
        request.priceDelta,
        currency,
      );
      await tx.bookingEditRequest.updateMany({
        where: { id: request.id, ...OPEN_CHANGE },
        data: { status: BookingEditRequestStatus.expired },
      });
      const done = await tx.refund.findFirst({
        where: { editRequestId: request.id },
      });
      return (
        done ??
        (await queueRefund(tx, {
          target: changeOf(b.kind, b.id),
          paymentId: payment.id,
          editRequestId: request.id,
          intent,
          amount: request.priceDelta,
          currency,
          reason: "Booking change not applied — payment refunded",
          sendKey: `booking-edit-undo-${request.id}`,
        }))
      );
    });
    await sendRefund(refund.id);
    await bookingCache.invalidateAll();
    announceToUser(b.citizenId, "bookings");
    announceToAdmins("bookings");
  }

  static async confirmDeltaPayment(id: string, requesterId: string) {
    const request = await BookingEditRequestRepo.findById(id);
    if (!request) throw new Error("Edit request not found");
    const { citizenId, ownerId } = await this.loadBookingAndOwner(request);
    if (citizenId !== requesterId) {
      // Neither side of the booking: the same answer as a missing request
      // (api#899).
      throw new Error(
        ownerId === requesterId ? "Unauthorized" : "Edit request not found",
      );
    }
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
    const b = await this.load(kind, bookingId, {
      userId: viewerId,
      canReadAll,
    });
    const isOwner = viewerId === b.ownerId;
    if (!isOwner && viewerId !== b.citizenId && !canReadAll) {
      throw new Error("Booking not found");
    }
    const [lines, changes, payments, refunds] = await Promise.all([
      this.linesOf(b),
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
      lines: this.shownLines(lines),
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

  /**
   * Price rows as history: each purchase with what is left of it, was refunded
   * and was kept. What was only worked out for an older booking is left out (its
   * original purchase is one row of recorded totals), so an estimate is never
   * read as the price that was agreed.
   */
  private static shownLines(lines: StoredPriceLine[]) {
    const balances = purchaseBalances(lines);
    const unknown = {
      unitPrice: null,
      includedGuests: null,
      feePercent: null,
      fixedFeeAmount: null,
    };
    const old = lines.filter((l) => l.kind === "original" && l.estimated);
    const oldIds = new Set(old.map((l) => l.id));
    const oldTotals = amountsOf(old);
    const sumOld = (key: "refunded" | "kept") =>
      balances
        .filter((p) => oldIds.has(p.lineId))
        .reduce((sum, p) => sum.plus(p[key]), D(0));
    return [
      ...(old.length > 0
        ? [
            {
              ...old[0],
              ...unknown,
              item: "base" as const,
              units: null,
              billingRate: null,
              itemsAmount: oldTotals.items,
              discountAmount: oldTotals.discount,
              platformFeeAmount: oldTotals.platformFee,
              totalAmount: oldTotals.total,
              balance: {
                unitsLeft: null,
                refunded: sumOld("refunded"),
                kept: sumOld("kept"),
              },
            },
          ]
        : []),
      ...lines
        .filter((l) => !oldIds.has(l.id))
        .map((l) => {
          const own = balances.find((p) => p.lineId === l.id);
          return {
            ...l,
            ...(l.estimated && { ...unknown, reversesId: old[0]?.id }),
            ...(own && {
              balance: {
                unitsLeft: own.unitsLeft,
                refunded: own.refunded,
                kept: own.kept,
              },
            }),
          };
        }),
    ];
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
