import EventChatSvc from "../event-chat/event-chat.service";
import { agreedPolicy } from "../cancellation-policy/agreed-policy";
import { bookingDays } from "../../utils/booking-days";
import { assertQuotedTotal, buildPriceQuote } from "../pricing/price-quote";
import { venueItemsTotal } from "../pricing/venue-price";
import { originalPriceLines } from "../pricing/booking-price-lines";
import { voidOpenChanges } from "../booking-edit-request/open-changes";
import { queueRefund, sendRefunds } from "../refund/refund-outbox";
import LatePaymentSvc, { paidTooLate } from "../refund/late-payment.service";
import { AppError, notFound } from "../../utils/errors";
import { manilaDay, manilaDays } from "../../utils/manila-day";
import Stripe from "stripe";
import BookingRepo from "./booking.repository";
import {
  bookingBasics,
  bookingForGuest,
  bookingForViewer,
  guestTicketForBooking,
  guestForDoor,
  venueLineForStaff,
  seesWholeBooking,
} from "./booking.view";
import { withPlace, withViewerPlace } from "./booking.place";
import PlaceAccessSvc from "../place/place-access.service";
import { cannotChangeTo, statusesBefore } from "../../utils/booking-status";
import EventRepo from "../event/event.repository";
import EventRequestRepo from "../event-request/event-request.repository";
import EventRequestSvc from "../event-request/event-request.service";
import AppointmentAccess, {
  isVenueMayor,
} from "../appointment/appointment.access";
import EventTemplateSvc from "../event-template/event-template.service";
import {
  hasLocation,
  hasVenue,
  VENUE_REQUIRED,
  venueRequired,
} from "../event-template/package-venue";
import PaymentSvc from "../payment/payment.service";
import PaymentRepo from "../payment/payment.repository";
import PayoutEligibilityRepo from "../payout/payout-eligibility.repository";
import PayoutSvc from "../payout/payout.service";
import PricingSvc from "../pricing/pricing.service";
import {
  breakdownTotals,
  commissionPctOf,
  EVENT_CURRENCY,
  type EventBreakdown,
  lineSnapshot,
  eventTemplateLines,
} from "../pricing/event-breakdown";
import { PackagePriceTooLowError } from "../pricing/package-price";
import PackageRepriceNoticeSvc from "../event-template/package-reprice-notice.service";
import PromotionSvc from "../promotion/promotion.service";
import RefundSvc from "../refund/refund.service";
import EventConflictSvc from "../event-transaction/event-conflict.service";
import WaitlistSvc from "../waitlist/waitlist.service";
import NotificationService from "../notifications/user-notification.service";
import { AUTO_BOOK_MATCHED_ONLY, STRIPE_SECRET_KEY } from "../../config";
import {
  billedQuantity,
  calculateBillingPeriods,
  formatCurrency,
} from "../../utils/pricing";
import { fromStripeAmount } from "../../utils/currency";
import { bookingLink } from "../../utils/notification-links";
import { sendBookingCancelledEmail } from "../../utils/emails/cancellation";
import { tellGuestsCancelled } from "./booking-guest-notice";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import {
  BOOKING_NOT_OPEN,
  bookingNotOpenMessage,
  bookingWindowDecision,
  windowNeedsIdentity,
  type BookingWindow,
} from "./booking-window";
import AvailabilitySvc from "../availability/availability.service";
import { serviceBookingOverlaps } from "../service-booking/service-sessions";
import {
  AvailabilityConflictError,
  type AvailabilityCheckItem,
} from "../availability/availability.types";
import IdempotencySvc from "../idempotency/idempotency.service";
import { recordChangeBy } from "../audit/audit.service";
import {
  BookingStatus,
  ItemBookingStatus,
  EventCategory,
  InviteStatus,
  PaymentStatus,
  Prisma,
  RefundStatus,
  TransactionStatus,
  type PackageBilling,
  type Refund,
  type BillingRate,
} from "@prisma/client";
import { can } from "../../types/permissions";
import { bookingCache } from "../../utils/cache-namespaces";
import { lineCharge, moveAddedItem } from "./added-item-totals";
import {
  assertFoxerNotBlocked,
  blockedDayKeys,
} from "../availability/foxer-unavailability";
import { fingerprint } from "../../utils/cache.util";
import { closedDayKeys } from "../availability/blocked-days";
import { packageSupplierClosedDays } from "../availability/package-supplier-days";
import { payByOf, withPayBy } from "./booking-pay-by";
import {
  announceAdminQueueChanged,
  announceToAdmins,
  announceToUser,
} from "../../infrastructure/socket/invalidate";
import {
  countWithdrawnLocked,
  hasAgreed,
  hasWithdrawn,
  PACKAGE_SUPPLIER_LEFT,
} from "../event-template/template-partners";
import InvitationSvc from "../invitation/invitation.service";

type PublicTemplateWithOwners = NonNullable<
  Awaited<ReturnType<typeof EventTemplateSvc.getPublicTemplateWithItemOwners>>
>;

/** The optional lines of a package a person left out, by package line id. */
interface PackageChoices {
  excludedAssetIds?: string[];
  excludedServiceIds?: string[];
  excludedVenueIds?: string[];
}

/*
 * Every cached booking read hangs off one version counter, and every write
 * bumps it - including the five in other modules, which is why the namespace
 * itself lives in `utils/cache-namespaces`.
 *
 * A booking is the most closely watched row in the product - a guest pays and
 * looks straight at it - so these reads cannot be left to expire. Nor can they
 * be invalidated by name: the list keys carry a page, a page size and a hash of
 * the caller's filters, so the write path cannot enumerate them. One counter
 * for the whole module means one thing to remember at a write instead of a map
 * of key shapes that rots the first time someone adds an endpoint.
 *
 * The cost is that any booking write cools every booking read, for everyone.
 * That is the deliberate trade: see `versionedCache` in `cache.util.ts`.
 */

/** Long, because a bump retires it anyway - see the note on TTLs below. */
const AVAILABILITY_TTL = 300;

/**
 * Short, and invalidated. The TTL is the floor on how wrong these can be if a
 * bump is ever missed, not the mechanism keeping them right.
 */
const BOOKING_TTL = 30;

/**
 * When the door may check a booking's people in: from 3 hours before it
 * starts (early arrivals) to 3 hours after it ends (late check-ins at a long
 * night). The booking's own code, guest codes and personal QRs all use these
 * (api#597).
 */
export const GUEST_DOOR_OPENS_BEFORE_MS = 3 * 3_600_000;
export const GUEST_DOOR_CLOSES_AFTER_MS = 3 * 3_600_000;

/**
 * A booking is on three screens at once: the guest's, the host's, and the admin
 * Bookings tab. Announced from the service rather than the controllers because
 * `checkInAndSettle` reaches `updateStatus` without passing through one, and
 * every handler here has already loaded the booking to authorise the request.
 */
function announceBookingChanged(
  guestId: string | null | undefined,
  hostId: string | null | undefined,
) {
  announceToUser(guestId, "bookings");
  if (hostId && hostId !== guestId) announceToUser(hostId, "bookings");
  announceToAdmins("bookings");
}

/**
 * An error that already knows what the response should be.
 *
 * The handlers this service absorbed answered with 404, 409 and 403 directly,
 * and those distinctions are real - "no such ticket", "already checked in" and
 * "you are not the host" are three different things to the person holding the
 * phone. Mapping them from message text would have been the alternative, and
 * that is how `checkInBooking` used to do it. Mirrors `RoleAssignmentError`.
 */
/** The code a package booking is refused with when it leaves out a required item (api#856). */
export const REQUIRED_ITEM_EXCLUDED = "REQUIRED_ITEM_EXCLUDED";

export class BookingError extends AppError {
  constructor(message: string, status: number, code?: string) {
    super(message, status, code);
  }
}

/**
 * Whether the door may let someone in on this booking now (api#583): only a
 * paid booking, and only from 3 hours before it starts to 3 hours after it
 * ends. A cancelled booking, an unpaid one, or another day is refused.
 */
export function assertDoorOpen(booking: {
  status: string;
  startAt: Date;
  endAt: Date;
  event?: { eventStatus?: string | null } | null;
}) {
  if (booking.status === "cancelled") {
    throw new BookingError("This booking was cancelled.", 409);
  }
  // Checked on its own too (api#704): a booking that somehow stayed
  // `confirmed` must not admit anyone to a cancelled event, nor release
  // its payout through the check-in.
  if (booking.event?.eventStatus === "cancelled") {
    throw new BookingError("This event was cancelled.", 409);
  }
  if (booking.status === "pending" || booking.status === "disputed") {
    throw new BookingError("This booking isn't confirmed or paid.", 409);
  }
  const now = Date.now();
  if (now < booking.startAt.getTime() - GUEST_DOOR_OPENS_BEFORE_MS) {
    throw new BookingError(
      "It's too early to check guests in for this event.",
      409,
    );
  }
  if (now > booking.endAt.getTime() + GUEST_DOOR_CLOSES_AFTER_MS) {
    throw new BookingError("This event is over.", 409);
  }
}

/** A date as the booking page's calendar keys it: its Philippine day, "2027-06-01". */
const dayKey = manilaDay;

/**
 * Every calendar day a booking from `start` to `end` touches. `end` itself is
 * exclusive, so an event ending at midnight does not close the next day.
 */
function daysCovered(start: Date, end: Date): string[] {
  const days = manilaDays(start, end);
  return days.length > 0 ? days : [dayKey(start)];
}

/**
 * A package's availability clash, as a sentence for the guest. The checks
 * name the item by id ("Venue 3f2a… is not available"), which means nothing
 * to them; the Foxer travel message is already written for people.
 */
function toPackageConflict(err: unknown): unknown {
  if (!(err instanceof AvailabilityConflictError)) return err;
  const message =
    err.kind === "venue"
      ? "This venue is already booked on those dates. Please choose other dates."
      : err.kind === "asset"
        ? "Some of this package's gear is already booked on those dates. Please choose other dates."
        : err.message.startsWith("Service ")
          ? "One of this package's Foxers is already booked on those dates. Please choose other dates."
          : err.message;
  return new BookingError(message, 409, "AVAILABILITY_CONFLICT");
}

/**
 * A booking that did not exist a moment ago.
 *
 * Announced from here rather than from the controller, which is where it used
 * to happen - and so the draft-booking path, which shares `createBooking` and
 * never announced, now does too. That is the one behavioural difference the
 * extraction introduced: an extra socket ping telling a client to refetch a
 * list it is already looking at. `bookFromTemplate` announces again once its
 * escrow rows exist, because that is the point at which its booking is whole.
 */
function announceBookingCreated(userId: string) {
  announceAdminQueueChanged();
  announceToUser(userId, "bookings");
}

/** Attendee supplied when creating a booking or invited afterwards. */
export interface AttendeeInput {
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  /** Set when the guest already has a platform account. */
  userId?: string;
}

/**
 * Payload accepted by `createBooking`. Two paths share this shape:
 *  - direct venue booking — `venueId` plus `startDate`/`endDate`
 *  - booking an existing event — `eventId`, dates come from the event
 *
 * That is why the date fields are optional here: neither path requires all of
 * them, and which subset is mandatory is enforced in the branch that uses it.
 */
export interface CreateBookingInput {
  userId: string;
  eventId?: string;
  venueId?: string;
  startDate?: string | Date;
  endDate?: string | Date;
  guestCount?: number;
  totalAmount?: number;
  currency?: string;
  specialRequests?: string;
  attendees?: AttendeeInput[];
  /** Direct venue booking only — see the `venueId && !eventId` branch. */
  voucherCode?: string;
  /** Direct venue booking only: the total the person was shown. */
  quotedTotal?: number;
}

/** Caller identity used for role-based visibility filtering. */
export interface BookingViewerContext {
  userId?: string;
  systemRole?: string;
}

/** The most one booking line can hold (its `Decimal(12, 2)` column). */
const LINE_AMOUNT_MAX = 9_999_999_999.99;

/**
 * An added item priced by its rate over a long event can come to more than
 * a line can hold: refused plainly, not with a database error (api#860).
 */
function assertLineFits(amount: number) {
  if (amount > LINE_AMOUNT_MAX) {
    throw new BookingError(
      "This item costs too much over the event's time to add. Choose fewer pieces or a different rate.",
      400,
      "LINE_TOO_LARGE",
    );
  }
}

/** After an event ends with nobody checked in (Owner, api#1000). */
const UNATTENDED_COMPLETES_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export default class BookingSvc {
  /**
   * A package's booking windows (api#675): before `publicOpenAt`, only a
   * Citizen whose identity an admin verified (`User.identityVerifiedAt`) can
   * book, and only from `priorityOpenAt`. Opens nothing else: the booking is
   * priced, reserved and paid exactly like any other. Reads the user only
   * while the priority window is the one that decides.
   */
  static async assertBookingWindow(userId: string, window: BookingWindow) {
    const now = new Date();
    let identityVerified = false;
    if (windowNeedsIdentity(window, now)) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { identityVerifiedAt: true },
      });
      identityVerified = Boolean(user?.identityVerifiedAt);
    }
    const decision = bookingWindowDecision(window, identityVerified, now);
    if (!decision.open) {
      throw new AppError(
        bookingNotOpenMessage(decision),
        403,
        BOOKING_NOT_OPEN,
      );
    }
  }

  private static async requireVerifiedIdentity(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isEmailVerified: true },
    });

    if (!user) {
      throw notFound("User");
    }

    if (user.isEmailVerified !== true) {
      throw new AppError(
        "Please verify your email address before booking",
        403,
      );
    }
  }

  /**
   * Retires every cached booking read.
   *
   * Almost nothing needs to call this any more: `BookingRepo` and `PaymentRepo`
   * retire the cache at the write itself, so anything that reaches the database
   * through them is already covered. What is left for this is a write in
   * *another* repository that changes what a cached booking read returns - the
   * escrow rows in `EventRepo`, today the only case.
   *
   * Awaited rather than fired off inside `announceBookingChanged`: the socket
   * announce is deliberately fire-and-forget, and an un-awaited bump racing the
   * client's immediate refetch is the exact staleness this exists to prevent.
   */
  static async invalidateCaches(): Promise<void> {
    await bookingCache.invalidateAll();
  }

  /**
   * A booking event on its package's History (EventTemplateSvc.history). A
   * booking with no package (a direct venue booking) has no History to join.
   */
  private static async recordForPackage(
    actorId: string,
    action: string,
    templateId: string | null | undefined,
    metadata: Record<string, unknown>,
  ) {
    if (!templateId) return;
    await recordChangeBy(actorId, action, templateId, metadata);
  }

  /**
   * Shared by `createBooking`'s direct-venue-booking branch and
   * `previewVenuePrice` — mirrors AssetBookingSvc.priceAssetBooking's split
   * so the checkout screen's live total can never drift from what actually
   * gets charged. Voucher discount applies to the pre-fee subtotal.
   *
   * A venue's `price` is a flat package rate for up to `capacity` guests —
   * guest count itself never multiplies the price. The only place guests
   * affect the total is `extraGuests` beyond capacity, priced at the venue's
   * own `extraGuestRate` (also flat-rate-shaped: multiplied by the same
   * duration `rateMultiplier` as the base price, not by requested guests a
   * second time in some other unit). `needsApproval` tells the caller
   * whether this is a capacity-overage Request — see
   * `TransactionStatusSvc.transitionVenue`.
   */
  private static async priceVenueBooking(
    venue: {
      id: string;
      price: Prisma.Decimal;
      billingRate: string;
      category: string;
      capacity: number;
      extraGuestRate: Prisma.Decimal | null;
    },
    startAt: Date,
    endAt: Date,
    userId: string,
    guestCount: number,
    voucherCode?: string,
  ) {
    // The venue's own price for the dates and guests: the one rule a
    // quotation's venue line uses too (api#526).
    const { itemsTotal, extraGuests, periods } = venueItemsTotal(
      venue,
      startAt,
      endAt,
      guestCount,
    );
    const needsApproval = extraGuests > 0;

    let discountAmount = new Prisma.Decimal(0);
    let voucherId: string | null = null;
    let voucherCodeResolved: string | null = null;
    const voucherContext = {
      transactionType: "venue",
      category: venue.category,
      userId,
      venueId: venue.id,
    };
    if (voucherCode) {
      const validated = await PricingSvc.validateAndCalculateVoucher(
        voucherCode,
        itemsTotal.toNumber(),
        voucherContext,
      );
      discountAmount = new Prisma.Decimal(validated.discountAmount);
      voucherId = validated.voucher.id;
      voucherCodeResolved = validated.voucher.code;
    } else {
      const auto = await PricingSvc.findAutoApplyDiscount(
        itemsTotal.toNumber(),
        voucherContext,
      );
      if (auto) {
        discountAmount = new Prisma.Decimal(auto.discountAmount);
        voucherId = auto.voucher.id;
        voucherCodeResolved = auto.voucher.code;
      }
    }
    const discountedItemsTotal = itemsTotal.sub(discountAmount);
    const {
      percent: feePct,
      fixed: fixedFee,
      feePolicyId,
    } = await PricingSvc.directBookingFee({
      scope: "venue",
      category: venue.category,
    });
    const platformFeeAmount = discountedItemsTotal
      .mul(feePct / 100)
      .add(fixedFee);
    const totalAmount = discountedItemsTotal.add(platformFeeAmount);

    return {
      itemsTotal,
      discountAmount,
      voucherId,
      voucherCode: voucherCodeResolved,
      discountedItemsTotal,
      platformFeeAmount,
      totalAmount,
      needsApproval,
      extraGuests,
      periods,
      feePercent: feePct,
      fixedFee,
      feePolicyId,
    };
  }

  private static venueQuote(
    venue: { price: Prisma.Decimal; billingRate: string },
    pricing: Awaited<ReturnType<typeof BookingSvc.priceVenueBooking>>,
    startAt: Date,
    endAt: Date,
  ) {
    return {
      ...buildPriceQuote({
        pricing,
        // A venue has no currency of its own; its booking is charged in pesos.
        currency: EVENT_CURRENCY,
        billingRate: venue.billingRate,
        unitPrice: venue.price,
        periods: pricing.periods,
        startAt,
        endAt,
      }),
      needsApproval: pricing.needsApproval,
      extraGuests: pricing.extraGuests,
      /** The part of `itemsTotal` for guests over the venue's capacity. */
      extraGuestsAmount: pricing.itemsTotal
        .minus(venue.price.mul(pricing.periods))
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
        .toNumber(),
    };
  }

  /** Live price preview for the direct-venue-booking checkout screen — computes but never persists. */
  static async previewVenuePrice(data: {
    venueId: string;
    userId: string;
    startDate: string | Date;
    endDate: string | Date;
    guestCount: number;
    voucherCode?: string;
  }) {
    const venue = await prisma.venue.findUnique({
      where: { id: data.venueId },
    });
    if (!venue) throw notFound("Venue");

    const startAt = new Date(data.startDate);
    const endAt = new Date(data.endDate);
    const pricing = await this.priceVenueBooking(
      venue,
      startAt,
      endAt,
      data.userId,
      data.guestCount,
      data.voucherCode,
    );
    return this.venueQuote(venue, pricing, startAt, endAt);
  }

  /**
   * A citizen's own bookings — across all three booking models, since
   * nothing here shares one table — that overlap a date range they're about
   * to book something else into. Informational only: there is no limit on
   * how many things a citizen can book, and nothing here blocks the
   * booking being configured. This just answers "would this be the second
   * thing I have on that day," which the booking screens surface as a
   * heads-up, not an error.
   */
  static async getScheduleConflicts(
    userId: string,
    start: Date,
    end: Date,
  ): Promise<
    {
      id: string;
      type: "venue" | "event" | "asset" | "service";
      title: string;
      startDate: string;
      endDate: string;
    }[]
  > {
    const [bookings, assetBookings, serviceBookings] = await Promise.all([
      prisma.booking.findMany({
        where: {
          userId,
          status: { notIn: [BookingStatus.cancelled] },
          startAt: { lt: end },
          endAt: { gt: start },
        },
        select: {
          id: true,
          startAt: true,
          endAt: true,
          event: {
            select: {
              name: true,
              venueTransactions: {
                select: { venue: { select: { name: true } } },
              },
            },
          },
        },
      }),
      prisma.assetBooking.findMany({
        where: {
          userId,
          status: { not: "cancelled" },
          startDate: { lt: end },
          endDate: { gt: start },
        },
        select: {
          id: true,
          startDate: true,
          endDate: true,
          asset: { select: { name: true } },
        },
      }),
      // api#857: a booking of separate sessions clashes only on a session.
      prisma.serviceBooking.findMany({
        where: {
          userId,
          status: { not: "cancelled" },
          ...serviceBookingOverlaps(start, end),
        },
        select: {
          id: true,
          scheduledDate: true,
          endDate: true,
          sessions: {
            select: { startAt: true, endAt: true },
            orderBy: { position: "asc" },
          },
          service: { select: { name: true } },
        },
      }),
    ]);

    return [
      ...bookings.map((b) => ({
        id: b.id,
        type: (b.event?.venueTransactions?.[0]?.venue ? "venue" : "event") as
          "venue" | "event",
        title:
          b.event?.venueTransactions?.[0]?.venue?.name ??
          b.event?.name ??
          "Booking",
        startDate: b.startAt.toISOString(),
        endDate: b.endAt.toISOString(),
      })),
      ...assetBookings.map((b) => ({
        id: b.id,
        type: "asset" as const,
        title: b.asset?.name ?? "Equipment",
        startDate: b.startDate.toISOString(),
        endDate: b.endDate.toISOString(),
      })),
      ...serviceBookings.flatMap((b) =>
        (b.sessions.length > 0
          ? b.sessions.filter((s) => s.startAt < end && s.endAt > start)
          : [{ startAt: b.scheduledDate, endAt: b.endDate ?? b.scheduledDate }]
        ).map((s) => ({
          id: b.id,
          type: "service" as const,
          title: b.service?.name ?? "Service",
          startDate: s.startAt.toISOString(),
          endDate: s.endAt.toISOString(),
        })),
      ),
    ];
  }

  /**
   * Confirms a ₱0 booking immediately without creating a pending payment or
   * calling Stripe (api#574). Uses `PaymentSvc.settleBooking` so the same
   * confirmation side effects run (notifications, First Booking badge, held
   * guest invitations, transaction approval, cache invalidation).
   */
  private static async confirmFreeBooking<
    T extends { id: string; status: BookingStatus },
  >(booking: T): Promise<T> {
    const confirmed = await PaymentSvc.settleBooking(booking.id);
    return confirmed
      ? { ...booking, status: BookingStatus.confirmed }
      : booking;
  }

  static async createBooking(
    data: CreateBookingInput,
    { venueChecked = false } = {},
  ) {
    await this.requireVerifiedIdentity(data.userId);

    const {
      attendees,
      eventId,
      venueId,
      startDate,
      endDate,
      userId,
      voucherCode: _voucherCode,
      quotedTotal,
      ...rest
    } = data;

    // ── Venue direct booking path ────────────────────────────────────────
    if (venueId && !eventId) {
      const venue = await prisma.venue.findUnique({
        where: { id: venueId },
        include: { mayor: true },
      });
      if (!venue) throw notFound("Venue");
      // Only a venue its Mayor offers right now: not one in review, archived
      // or rejected.
      if (venue.status !== "available") {
        throw new AppError(
          "This venue isn't currently taking bookings",
          409,
          "LISTING_UNAVAILABLE",
        );
      }

      // A direct venue booking has no event to inherit dates from, so the
      // caller must supply them.
      if (!startDate || !endDate) {
        throw new AppError(
          "startDate and endDate are required to book a venue",
          400,
        );
      }

      const startAt = new Date(startDate);
      const endAt = new Date(endDate);

      // `data.totalAmount` is never trusted here, voucher or not — a client
      // that omitted the voucher code used to have its raw `totalAmount`
      // charged verbatim, which let anyone book a venue for whatever price
      // they sent. The server-computed price is the only one anyone charges.
      const pricing = await this.priceVenueBooking(
        venue,
        startAt,
        endAt,
        userId,
        data.guestCount || 1,
        data.voucherCode,
      );
      assertQuotedTotal(quotedTotal, () =>
        this.venueQuote(venue, pricing, startAt, endAt),
      );
      const itemsTotal = pricing.itemsTotal;
      const discountAmount = pricing.discountAmount;
      const voucherId = pricing.voucherId;
      const discountedItemsTotal = pricing.discountedItemsTotal;
      const platformFeeAmount = pricing.platformFeeAmount;
      const totalAmount = pricing.totalAmount;
      const needsApproval = pricing.needsApproval;

      // Create a minimal Event (no template — direct venue booking)
      const expiresAt = new Date();
      expiresAt.setHours(expiresAt.getHours() + 24);
      const confirmationDeadline = needsApproval
        ? new Date(
            Date.now() + this.CONFIRMATION_DEADLINE_HOURS * 60 * 60 * 1000,
          )
        : null;

      // Keep every database row for this booking in one transaction. If the
      // locked availability check rejects it, the Event, supplier line,
      // Booking, invoice and pending Payment all roll back together.
      const booking = await prisma.$transaction(async (tx) => {
        const event = await EventRepo.create(
          {
            clientId: userId,
            organizerId: venue.mayorId,
            name: `${venue.name} Booking`,
            description: venue.description,
            eventCategory: EventCategory.other,
            startAt,
            endAt,
            guestCount: data.guestCount || 1,
            totalAmount,
            itemsTotal,
            hostMarkupAmount: 0,
            platformFeeAmount,
            feePolicyId: pricing.feePolicyId,
            discountAmount,
            voucherId,
            requestStatus: "approved",
            eventStatus: "pending",
            targetCity: venue.city,
            targetState: venue.state,
            targetCountry: venue.country,
          },
          tx,
        );

        // The venue row lock and its supplier reservation use the same tx.
        await AvailabilitySvc.reserve(tx, [
          {
            kind: "venue",
            itemId: venue.id,
            dateRange: { start: startAt, end: endAt },
          },
        ]);

        // `specialRequests` is deliberately not stored on the Booking.
        const { specialRequests: _specialRequests, ...bookingData } = rest;
        const createdBooking = await BookingRepo.create(
          {
            ...bookingData,
            guestCount: data.guestCount ?? 1,
            totalAmount,
            startAt,
            endAt,
            expiresAt,
            event: { connect: { id: event.id } },
            user: { connect: { id: userId } },
            // What was agreed, for any later change (api#851).
            priceLines: {
              create: originalPriceLines({
                ...pricing,
                unitPrice: venue.price,
                billingRate: venue.billingRate,
                units: pricing.periods,
                includedGuests: venue.capacity,
                extraGuests: {
                  unitPrice: venue.extraGuestRate ?? 0,
                  units: pricing.extraGuests * pricing.periods,
                },
              }),
            },
          },
          tx,
        );

        // Agreed price is net of the voucher discount. The payout logic adds
        // back platform-funded discounts when it calculates the supplier cut.
        await tx.eventVenueTransaction.create({
          data: {
            eventId: event.id,
            bookingId: createdBooking.id,
            venueId: venue.id,
            providerId: venue.mayorId,
            agreedPrice: discountedItemsTotal,
            status: needsApproval ? "pending_provider_confirmation" : "pending",
            confirmationDeadline,
            currency: "PHP",
          },
        });

        if (Number(totalAmount) > 0) {
          await PaymentSvc.createPayment(
            {
              bookingId: createdBooking.id,
              amount: Number(totalAmount),
              currency: data.currency ?? "PHP",
              method: "pending",
              paymentType: "full",
              expiresAt,
            },
            tx,
          );
        }

        return createdBooking;
      });
      await this.invalidateCaches();
      const isFree = Number(totalAmount) <= 0;
      const finalBooking =
        isFree && !needsApproval
          ? await this.confirmFreeBooking(booking)
          : booking;
      if (isFree && !needsApproval && voucherId && Number(discountAmount) > 0) {
        prisma.voucherRedemption
          .create({
            data: {
              voucherId,
              userId,
              eventId: booking.eventId,
              discountAmount,
            },
          })
          .catch((e) =>
            console.error(
              `Failed to record voucher redemption for free booking ${booking.id}`,
              e,
            ),
          );
      }
      // Award bookEvent reward via RewardService (idempotent, budget-capped)
      import("../reward/reward.service")
        .then(({ default: RewardService }) => {
          return RewardService.grant({
            userId,
            action: "book_event",
            refType: "booking",
            refId: finalBooking.id,
            bookingFeeAmount: Number(platformFeeAmount || 0),
          });
        })
        .catch(() => {});

      announceBookingCreated(userId);
      return finalBooking;
    }

    // ── Existing event-based booking path ────────────────────────────────
    if (!data.eventId) throw new AppError("eventId is required", 400);
    const event = await EventRequestRepo.findById(data.eventId);
    if (!event) throw notFound("Event");
    // Only your own event: booking another person's by its id made you a
    // guest of it, which reveals a private Place's address (api#672, audit
    // SEC-01). Every app flow books an event the person just created.
    if (event.clientId !== userId) {
      throw new AppError("You can only book your own event.", 403);
    }
    if (!venueChecked && !(await EventRequestRepo.hasVenue(data.eventId))) {
      throw venueRequired(
        "This event has no venue or place yet, so it can't be booked.",
      );
    }

    // The package's booking windows (api#675), the same check
    // `bookFromTemplate` runs before it creates anything. No perk opens
    // them: the `early_bird` check this replaces is retired.
    if (event.template) {
      await this.assertBookingWindow(userId, event.template);
    }

    const guestCount = data.guestCount ?? 1;
    if ((attendees?.length ?? 0) > guestCount) {
      throw new AppError(
        `The guest list has more people than the ${guestCount} booked.`,
        400,
        "GUEST_LIST_FULL",
      );
    }

    const attendeesWithTickets = (attendees ?? []).map((a) => ({
      ...a,
      invitedById: userId,
      isDraft: true,
    }));

    const expiresAt = new Date();
    expiresAt.setHours(expiresAt.getHours() + 24);

    // `data.totalAmount` is never trusted here either — the event row already
    // carries a server-computed total (set at creation, either by the venue
    // branch above or by `bookFromTemplate`'s template pricing), so a client
    // sending a request straight at this branch (e.g. `POST /booking/create`)
    // can no longer charge whatever `totalAmount` it puts in the body.
    const totalAmount = event.totalAmount.toNumber();

    const { specialRequests: _, ...cleanRest } = rest;

    const booking = await BookingRepo.create({
      ...cleanRest,
      guestCount: data.guestCount ?? 1,
      totalAmount,
      // The Event's own server-computed parts (#264 T8.1): the commission
      // total, the FoxPassport fee and the processing fee.
      hostMarkup: event.hostMarkupAmount,
      platformFee: event.platformFeeAmount,
      processingFee: event.processingFeeAmount,
      startAt: event.startAt,
      endAt: event.endAt,
      expiresAt,
      // Always `pending`: only its payment confirms a booking. The
      // `priority_access` perk used to confirm it unpaid, which let a door
      // check-in pay its Suppliers out of platform funds (api#672, SEC-01).
      event: { connect: { id: data.eventId } },
      user: { connect: { id: userId } },
      attendees: { create: attendeesWithTickets },
    });

    const isFree = totalAmount <= 0;
    if (!isFree) {
      await PaymentSvc.createPayment({
        bookingId: booking.id,
        amount: totalAmount,
        currency: data.currency || "PHP",
        method: "pending",
        paymentType: "full",
        expiresAt,
      });
    }
    const finalBooking = isFree
      ? await this.confirmFreeBooking(booking)
      : booking;

    // Award bookEvent reward via RewardService (idempotent, budget-capped)
    import("../reward/reward.service")
      .then(({ default: RewardService }) => {
        return RewardService.grant({
          userId,
          action: "book_event",
          refType: "booking",
          refId: finalBooking.id,
          bookingFeeAmount: Number(event.platformFeeAmount || 0),
        });
      })
      .catch(() => {});

    announceBookingCreated(userId);
    return finalBooking;
  }

  /**
   * Filters accepted from the query string.
   *
   * `filters` used to be the raw `req.query` spread straight into a Prisma
   * `where`. Express parses nested bracket syntax by default, so
   * `?user[email][contains]=@gmail.com` became a Prisma operator the caller
   * controlled — on an endpoint that also had no authentication and returned
   * every customer's name and email.
   *
   * An allow-list of scalars, coerced, is the whole fix for that half.
   */
  private static buildFilters(
    query: Record<string, unknown>,
  ): Prisma.BookingWhereInput {
    const where: Prisma.BookingWhereInput = {};

    const str = (v: unknown) => (typeof v === "string" ? v : undefined);

    const status = str(query.status);
    if (status && status in BookingStatus) {
      where.status = status as BookingStatus;
    }

    const eventId = str(query.eventId);
    if (eventId) where.eventId = eventId;

    const userId = str(query.userId);
    if (userId) where.userId = userId;

    if (query.checkedIn === "true") where.checkedIn = true;
    if (query.checkedIn === "false") where.checkedIn = false;

    // `hostId` is not a column on Booking — the host is the event's organiser.
    // The client has been sending this for a while; unmapped it reached Prisma
    // as an unknown field.
    const hostId = str(query.hostId);
    if (hostId) where.event = { organizerId: hostId };

    return where;
  }

  /**
   * Bookings carry the customer's name and email, so this is scoped to what the
   * caller is party to. Admins see everything; anyone else sees bookings they
   * made, bookings on Events they own or organise (`event:view-sales`), and
   * bookings on Events held at a Venue they are Mayor or staff of
   * (`venue:view-bookings`) — see AppointmentAccess.
   *
   * The scope is applied with AND over the requested filters, so a filter
   * cannot widen it.
   */
  static async getAllBookings(
    query: Record<string, unknown>,
    page = 1,
    limit = 10,
    viewer?: BookingViewerContext,
  ) {
    await PaymentSvc.sweepExpiredPayments();

    const requested = this.buildFilters(query);
    // Asking for bookings on "my" events means every Event the viewer runs —
    // the ones they own and the ones they organise — not only `organizerId`,
    // which holds the Owner alone and would show an Organizer nothing.
    if (viewer?.userId && query.hostId === viewer.userId) {
      requested.event = AppointmentAccess.eventScope(
        viewer.userId,
        "event:view-sales",
      );
    }

    let where: Prisma.BookingWhereInput = requested;
    if (!can(viewer?.systemRole, "bookings:read:all")) {
      if (!viewer?.userId) throw new AppError("Unauthorized", 403);
      where = {
        AND: [
          requested,
          {
            OR: [
              { userId: viewer.userId },
              {
                event: AppointmentAccess.eventScope(
                  viewer.userId,
                  "event:view-sales",
                ),
              },
              {
                event: {
                  venueTransactions: {
                    some: {
                      status: TransactionStatus.approved,
                      venue: AppointmentAccess.venueScope(
                        viewer.userId,
                        "venue:view-bookings",
                      ),
                    },
                  },
                },
              },
            ],
          },
        ],
      };
    }

    const skip = (page - 1) * limit;

    // The `where` is caller-influenced and unbounded in length, so it is hashed
    // rather than spelled into the key. It already carries the viewer scope, so
    // two callers who share a key are entitled to the same rows - the hash is
    // the whole identity of the answer.
    const { bookings, total } = await bookingCache.cached(
      `list:${fingerprint(where)}:${page}:${limit}`,
      BOOKING_TTL,
      () => BookingRepo.findAll(where, skip, limit),
    );
    // After the cache: what each row may say depends on who asks. A row that
    // is here only through a Venue comes without the money (api#842).
    const sales = await this.salesSeenBy(bookings, viewer);
    return {
      bookings: bookings.map((b) =>
        sales.has(b.eventId) || seesWholeBooking(b, viewer)
          ? bookingForViewer(b, viewer)
          : bookingBasics(b),
      ),
      total,
    };
  }

  /** Of these bookings' Events, the ones whose sales `viewer` may see. */
  static async salesSeenBy(
    bookings: { eventId: string }[],
    viewer: BookingViewerContext | undefined,
  ): Promise<Set<string>> {
    if (!viewer?.userId || bookings.length === 0) return new Set();
    return AppointmentAccess.eventsWhere(
      bookings.map((b) => b.eventId),
      viewer.userId,
      "event:view-sales",
    );
  }

  /**
   * Booked dates for a template's calendar.
   *
   * Shared - every visitor to the same template gets the same answer - and the
   * only read here that would be safe on a TTL alone. It is in the namespace
   * anyway, so a booking made now clears the calendar that still offers that
   * date, rather than leaving five minutes in which two people can both be told
   * it is free.
   */
  static async getAvailability(templateId: string) {
    return bookingCache.cached(
      `availability:${templateId}`,
      AVAILABILITY_TTL,
      async () => {
        const now = new Date();
        const horizon = new Date(now.getFullYear() + 3, 0, 1);
        const [bookings, venueTaken, ownerBlocked, supplierDays] =
          await Promise.all([
            BookingRepo.findBookedStartsByTemplate(templateId),
            BookingRepo.findVenueTakenByTemplate(templateId),
            // Days the package's Event Foxer marked themselves unavailable.
            // Blocking or unblocking clears this cache (FoxerAvailabilitySvc).
            BookingRepo.findTemplateOwnerBlocked(templateId, now, horizon),
            // Days a service or gear Supplier in the package is booked or off
            // (api#815), so "Every Supplier is free that day" is true.
            packageSupplierClosedDays(templateId, { from: now, to: horizon }),
          ]);
        // Every day this package's venue is taken elsewhere or blocked, so
        // the date picker closes it up front instead of the booking failing
        // with AVAILABILITY_CONFLICT. Past days are dropped here; the
        // package's own bookings are already future-only from the query.
        const today = dayKey(new Date());
        const venueDays = [
          ...venueTaken.ranges.flatMap((r) => daysCovered(r.startAt, r.endAt)),
          ...venueTaken.blockedDates.map(dayKey),
          ...closedDayKeys(
            new Set(venueTaken.closedWeekdays),
            new Date(),
            new Date(now.getFullYear() + 3, 0, 1),
          ),
        ].filter((d) => d >= today);

        return {
          bookedDates: [
            ...new Set([
              ...bookings.map((b) => dayKey(b.startAt)),
              ...venueDays,
              ...blockedDayKeys(ownerBlocked, { from: today }),
              ...supplierDays,
            ]),
          ].sort(),
        };
      },
    );
  }

  /**
   * The single booking behind the booking page.
   *
   * The expiry sweep stays outside the cache: it is a write, and skipping it on
   * a cache hit would leave expired payments pending for as long as the entry
   * lived. Only the read is cached.
   *
   * What each person may see of it is worked out *after* the cache
   * (`getBookingForViewer`), so one entry serves the guest, the host and an
   * admin - the key cannot depend on who is asking without multiplying the
   * entries by the audience.
   */
  static async getBookingById(id: string, { sweep = true } = {}) {
    // Lazy cleanup. Skipped by a check made before acting on the booking:
    // it could cancel a booking whose payment is about to be confirmed.
    if (sweep) await PaymentSvc.sweepExpiredPayments();
    const booking = await bookingCache.cached(`byId:${id}`, BOOKING_TTL, () =>
      BookingRepo.findById(id),
    );
    if (!booking) throw notFound("Booking");
    return booking;
  }

  /**
   * `getBookingById` for a request from outside - the route's door. The read
   * above trusts its caller (payment confirmation, the cache specs); this one
   * doesn't, because the route used to hand any booking, with its guest list
   * and payments, to anyone who had its id, signed in or not.
   *
   * Who may see it: the guest who booked, an invited attendee with an
   * account, an admin, and whoever runs the Event or a Venue it books - its
   * Owner or Mayor, and staff whose Appointment lets them see bookings or
   * check guests in. Everyone else gets "not found", so an id reveals
   * nothing about whether the booking exists.
   *
   * The guest list is narrower than the booking (api#550): all of it for the
   * citizen who booked and an admin; a guest's own entry for that guest; names,
   * answers and check-in state on a closed list for whoever may check guests
   * in; for everyone else only how many (`attendeeCount`). The booking's own
   * ticket and payment id are for the first two only (api#552).
   */
  /**
   * One booking as `viewer` may have it. The citizen who booked and a guest
   * on it also get who runs the door (api#605), so they know who may scan
   * them; staff and the venue already know.
   *
   * What it cost is for the citizen who booked, admins, and the Event's team
   * with `event:view-sales`. An invited guest, the door and a Venue's staff
   * get named fields only: no booker's email, amount, or Supplier's terms,
   * except a Mayor their own Venue's line (api#842).
   */
  static async getBookingForViewer(id: string, viewer?: BookingViewerContext) {
    const [booking] = await this.withPlaces(
      [await this.readBookingForViewer(id, viewer)],
      viewer,
    );
    const userId = viewer?.userId;
    const isParty =
      !!userId &&
      (booking.userId === userId ||
        booking.attendees.some((a) => "userId" in a && a.userId === userId));
    // The deadline is for whoever pays: the citizen who booked (api#815).
    const payBy =
      !!userId && booking.userId === userId
        ? {
            payBy:
              (
                await payByOf([
                  {
                    id: booking.id,
                    status: booking.status,
                    expiresAt:
                      "expiresAt" in booking ? booking.expiresAt : null,
                  },
                ])
              ).get(booking.id) ?? null,
          }
        : {};
    if (!isParty || !booking.eventId) return { ...booking, ...payBy };
    return {
      ...booking,
      ...payBy,
      doorTeam: await AppointmentAccess.doorTeam(booking.eventId),
    };
  }

  /**
   * Bookings with the private Place each event is held at, as `viewer` may see
   * it now. Run on what comes out of the cache, never on what goes in: the
   * answer differs by viewer and ends with their booking (api#840).
   */
  private static async withPlaces<
    T extends { eventId: string; event?: { placeId?: string | null } | null },
  >(bookings: T[], viewer: BookingViewerContext | undefined): Promise<T[]> {
    const places = await PlaceAccessSvc.placesOf(
      viewer,
      bookings.filter((b) => b.event?.placeId).map((b) => b.eventId),
    );
    return bookings.map((b) => withViewerPlace(b, places.get(b.eventId)));
  }

  /**
   * Throws the same 404 as a missing booking unless `viewer` may see this one
   * (GET /bookings/:id's rule). Run before the routes that act on a booking,
   * so their own "only the client may…" answers can't confirm to a stranger
   * that an id exists (api#899).
   */
  static async assertCanSee(id: string, viewer?: BookingViewerContext) {
    await this.readBookingForViewer(id, viewer, { sweep: false });
  }

  private static async readBookingForViewer(
    id: string,
    viewer?: BookingViewerContext,
    opts: { sweep?: boolean } = {},
  ) {
    const booking = await this.getBookingById(id, opts);
    const userId = viewer?.userId;
    if (!userId) throw notFound("Booking");
    const attendeeCount = booking.attendees.length;

    if (seesWholeBooking(booking, viewer)) {
      return { ...bookingForViewer(booking, viewer), attendeeCount };
    }

    const own = booking.attendees
      .filter((a) => a.userId === userId)
      .map((attendee) => guestTicketForBooking(booking, attendee));

    const eventId = booking.eventId;
    const [checksIn, seesSales] = await Promise.all([
      AppointmentAccess.canOnEvent(eventId, userId, "booking:check-in"),
      AppointmentAccess.canOnEvent(eventId, userId, "event:view-sales"),
    ]);
    const attendees = [
      ...own,
      ...(checksIn && booking.isGuestListLocked
        ? booking.attendees.filter((a) => a.userId !== userId).map(guestForDoor)
        : []),
    ];
    if (seesSales) {
      return {
        ...bookingForViewer(booking, viewer),
        attendees,
        attendeeCount,
      };
    }

    const venueLines: ReturnType<typeof venueLineForStaff>[] = [];
    for (const tx of booking.venueTransactions ?? []) {
      if (
        await AppointmentAccess.canOnVenue(
          tx.venueId,
          userId,
          "venue:view-bookings",
        )
      ) {
        venueLines.push(venueLineForStaff(tx, isVenueMayor(tx.venue, userId)));
      }
    }
    // The door and a Venue's staff need the event and its guests, not the
    // money: no totals, Supplier terms or booker's email (api#842).
    if (checksIn || venueLines.length > 0) {
      return {
        ...bookingBasics(booking),
        venueTransactions: venueLines,
        attendees,
        attendeeCount,
      };
    }

    // Last, so a guest who also works on the event keeps their team's view.
    if (own.length > 0) {
      return { ...bookingForGuest(booking, userId), attendeeCount };
    }

    throw notFound("Booking");
  }

  /**
   * Three reads the controller used to do against `prisma` itself. They are
   * pass-throughs and stay that way until the writes around them move too - a
   * controller may not reach the repository, so they need a door here, and a
   * thin one is honest about how little shaping there is to do.
   *
   * None is cached. The first decides a refund amount, and the other two
   * authorise a door scan: all three are read to make a decision rather than to
   * fill a screen, and a bounded staleness is not acceptable in any of them.
   */
  static async getForCancellation(id: string) {
    return BookingRepo.findForCancellation(id);
  }

  static async getByTicketCode(ticketCode: string) {
    return BookingRepo.findByTicketCode(ticketCode);
  }

  static async getAttendeeByTicketCodeForCheckIn(ticketCode: string) {
    return BookingRepo.findAttendeeByTicketCodeForCheckIn(ticketCode);
  }

  static async addAttendee(
    bookingId: string,
    data: AttendeeInput,
    inviterId: string,
  ) {
    const [added] = await this.addAttendees(bookingId, [data], inviterId);
    return added;
  }

  /**
   * Only the citizen who booked keeps the guest list, and it never holds more
   * people than were booked. All of `attendees` are added, or none.
   */
  static async addAttendees(
    bookingId: string,
    attendees: AttendeeInput[],
    inviterId: string,
  ) {
    let ticketActive = false;
    const added = await BookingRepo.addAttendees(
      bookingId,
      attendees.map((a) => ({
        firstName: a.firstName,
        lastName: a.lastName,
        email: a.email,
        phone: a.phone,
        userId: a.userId,
        invitedById: inviterId,
        isDraft: true,
      })),
      (booking) => {
        ticketActive =
          (booking.status === BookingStatus.confirmed ||
            booking.status === BookingStatus.active ||
            booking.status === BookingStatus.completed) &&
          (!!booking.stripePaymentId || booking.totalAmount.toNumber() === 0);
        if (booking.userId !== inviterId) {
          throw new AppError("Unauthorized", 403);
        }
        if (booking.isGuestListLocked) {
          throw new AppError("Guest list is locked", 409);
        }
        const emails = new Set(
          booking.attendees.flatMap((a) =>
            a.email ? [a.email.toLowerCase()] : [],
          ),
        );
        for (const { email } of attendees) {
          if (!email) continue;
          if (emails.has(email.toLowerCase())) {
            throw new AppError("Guest with this email already invited", 409);
          }
          emails.add(email.toLowerCase());
        }
        // Places kept open to the public (api#547) are not free for the list.
        const open = booking.publicListing?.openSpots ?? 0;
        if (
          booking.attendees.length + attendees.length + open >
          booking.guestCount
        ) {
          throw new AppError(
            open > 0
              ? `This booking is for ${booking.guestCount} guests, and ${open} of those places are open to the public. Lower the open spots, remove someone from the list or change the number of guests first.`
              : `This booking is for ${booking.guestCount} guests. Remove someone from the list or change the number of guests first.`,
            409,
            "GUEST_LIST_FULL",
          );
        }
      },
    );
    // Guest ticket codes are door credentials. Assignment and invitation
    // responses are allowed before payment, but those credentials activate
    // only once the booking reaches a paid lifecycle state.
    if (!ticketActive) {
      return added.map((attendee) => ({ ...attendee, ticketCode: null }));
    }
    return added;
  }

  static async removeAttendee(attendeeId: string, userId: string) {
    const attendee = await BookingRepo.findAttendeeById(attendeeId);
    if (!attendee || attendee.inviteStatus === InviteStatus.cancelled) {
      throw notFound("Attendee");
    }

    const booking = attendee.booking;
    if (booking.userId !== userId) {
      // Someone who can see the booking (the guest, the event's team) hears
      // they can't; anyone else hears what a missing guest answers (api#899).
      const seesIt =
        attendee.userId === userId ||
        (await this.readBookingForViewer(
          booking.id,
          { userId },
          {
            sweep: false,
          },
        ).then(
          () => true,
          () => false,
        ));
      throw seesIt ? new AppError("Unauthorized", 403) : notFound("Attendee");
    }
    if (booking.isGuestListLocked)
      throw new AppError("Guest list is locked", 409);
    // The door team works from this list once the event is on (api#590).
    if (booking.startAt <= new Date()) {
      throw new AppError(
        "The event has started, so its guest list can't change.",
        409,
      );
    }

    const removed = await BookingRepo.removeAttendee(attendeeId);
    await EventChatSvc.sync(attendee.bookingId);

    // Someone who joined a public event is a stranger to the citizen: they
    // hear they were taken off, rather than finding out at the door.
    if (attendee.joinedAt && attendee.userId) {
      const day = booking.startAt.toLocaleDateString("en-PH", {
        timeZone: "Asia/Manila",
        dateStyle: "medium",
      });
      NotificationService.create({
        userId: attendee.userId,
        type: "PUBLIC_EVENT_REMOVED",
        title: "You were taken off an event",
        message: `The host took you off ${booking.event?.name ?? "an event"} on ${day}, so your ticket no longer works.`,
        metadata: { bookingId: booking.id },
      }).catch((e) =>
        console.error(`Removed guest ${attendee.userId} was not told`, e),
      );
    }
    return removed;
  }

  /**
   * Closes the list and invites everyone on it not invited yet (api#569). A
   * booking still waiting for payment invites them once it is confirmed.
   */
  static async finalizeGuestList(bookingId: string, userId: string) {
    await this.setGuestListLocked(bookingId, userId, true);
    const invited = await InvitationSvc.sendForBooking(bookingId);
    return { message: "Guest list finalized and visible to host", invited };
  }

  /** Opens a closed list again; the host no longer sees who is on it. */
  static async reopenGuestList(bookingId: string, userId: string) {
    await this.setGuestListLocked(bookingId, userId, false);
    return { message: "Guest list open again" };
  }

  private static async setGuestListLocked(
    bookingId: string,
    userId: string,
    locked: boolean,
  ) {
    await BookingRepo.setGuestListLocked(bookingId, locked, (booking) => {
      if (booking.userId !== userId) throw new AppError("Unauthorized", 403);
      if (
        (booking.status !== BookingStatus.pending &&
          booking.status !== BookingStatus.confirmed) ||
        booking.startAt <= new Date()
      ) {
        throw new AppError("This guest list can no longer be changed", 409);
      }
    });
  }

  /**
   * Answers an invitation as a signed-in Citizen, by guest id (api#569): only
   * the invited account, or the account whose verified email was invited,
   * which is then linked. The ticket code no longer answers: it is the door
   * ticket, and the link token (InvitationSvc.respondByToken) is the
   * invitation now.
   */
  static async respondToInvite(
    attendeeId: string,
    status: "accepted" | "declined",
    userId?: string,
  ) {
    return InvitationSvc.respondAsAccount(attendeeId, status, userId);
  }

  /** `viewer` is who asks: the citizen who booked, or an admin. */
  static async getUserBookings(
    userId: string,
    page = 1,
    limit = 10,
    viewer: BookingViewerContext = { userId },
  ) {
    const skip = (page - 1) * limit;

    const { bookings, total } = await bookingCache.cached(
      `user:${userId}:${page}:${limit}`,
      BOOKING_TTL,
      async () => {
        const { bookings, total } = await BookingRepo.findByUserId(
          userId,
          skip,
          limit,
        );
        return { bookings: bookings.map(withPlace), total };
      },
    );
    return {
      bookings: await withPayBy(await this.withPlaces(bookings, viewer)),
      total,
    };
  }

  static async getUpcomingBookings(userId: string) {
    const bookings = await bookingCache.cached(
      `upcoming:${userId}`,
      BOOKING_TTL,
      async () =>
        (await BookingRepo.findUpcomingByUserId(userId)).map(withPlace),
    );
    return withPayBy(await this.withPlaces(bookings, { userId }));
  }

  // The same lifecycle as gear and service bookings (utils/booking-status.ts).
  // This is also the payout trigger point — see
  // docs/adr/0002-stripe-connect-payouts.md — so the citizen who booked may
  // start a booking but never complete it.
  static async updateStatus(id: string, status: string, requesterId: string) {
    const booking = await BookingRepo.findById(id);
    if (!booking) throw notFound("Booking");

    const isOwner = booking.userId === requesterId;
    let isOrganizer = booking.event?.organizerId === requesterId;
    // Anyone else who may check guests in — an Organizer, a Check-in Helper,
    // or venue staff on the day — may only push a booking to `completed` (the
    // status check-in settles to), never `cancelled` or anything else, which
    // stay the Event Owner's call alone. See AppointmentAccess.canOnEvent.
    if (
      !isOrganizer &&
      status === ItemBookingStatus.completed &&
      booking.event
    ) {
      isOrganizer = await AppointmentAccess.canOnEvent(
        booking.event.id,
        requesterId,
        "booking:check-in",
      );
    }
    const allowed =
      isOrganizer || (isOwner && status !== ItemBookingStatus.completed);
    if (!allowed) throw new AppError("Unauthorized", 403);

    const updated = await BookingRepo.updateStatus(
      id,
      status as ItemBookingStatus,
      statusesBefore(status),
      isOwner,
    );
    if (!updated) throw cannotChangeTo(status);
    await this.afterStatusChange(booking, status);
    return updated;
  }

  /**
   * What follows a booking's status change, once it is written: its Event's
   * status, and on `completed` the payouts, the guest's stamp and the XP.
   * Shared by `updateStatus` and `settleForReview`, so a booking settled by
   * an admin's review goes through exactly what check-in does.
   */
  private static async afterStatusChange(
    booking: NonNullable<Awaited<ReturnType<typeof BookingRepo.findById>>>,
    status: string,
    { byReview = false }: { byReview?: boolean } = {},
  ) {
    const id = booking.id;
    // Check-in settles a booking through here, so this is where its Event
    // reaches `completed`.
    await EventRequestSvc.syncStatusFromBookings(booking.eventId);

    if (status === ItemBookingStatus.completed) {
      // Payout failures must never fail the status-update response — log and move on.
      try {
        await PayoutSvc.createPayoutsForEventBooking(id);
      } catch (err) {
        console.error(`Payout failed for booking ${id}`, err);
      }
      try {
        const PassportSvc = (await import("../passport/passport.service"))
          .default;
        await PassportSvc.issueStamp(id, { byReview });
      } catch (err) {
        console.error(`Passport stamp failed for booking ${id}`, err);
      }
      // Check VenueFoxer specialization for the venue owner
      import("../users/specialization.service")
        .then(async ({ default: SpecializationSvc }) => {
          const venueTx = await prisma.eventVenueTransaction.findFirst({
            where: {
              eventId: booking.event?.id ?? booking.eventId,
            },
            select: { providerId: true, venueId: true },
          });
          if (venueTx?.providerId && venueTx.venueId) {
            SpecializationSvc.checkVenueFoxer(
              venueTx.venueId,
              venueTx.providerId,
            ).catch(() => {});
          }
        })
        .catch(() => {});

      // Check EventFoxer specialization
      import("../users/specialization.service")
        .then(async ({ default: SpecializationSvc }) => {
          const organizerId = booking.event?.organizerId;
          const eventCategory = booking.event?.eventCategory;
          if (organizerId && eventCategory) {
            await SpecializationSvc.checkEventFoxer(organizerId, eventCategory);
          }
        })
        .catch(() => {});
    } else if (
      status === ItemBookingStatus.cancelled ||
      status === "cancelled"
    ) {
      await import("../reward/reward.service")
        .then(({ default: RewardService }) => {
          return RewardService.reverse({
            refType: "booking",
            refId: id,
            reason: "Booking cancelled",
          });
        })
        .catch((err) =>
          console.error(`Reward reversal failed for booking ${id}`, err),
        );
    }

    announceBookingChanged(booking.userId, booking.event?.organizerId);
  }

  /**
   * An admin settles one booking of an Event flagged for review: it ended
   * and nobody was checked in (EventRequestSvc.flagUnattendedPast).
   *
   * `attended` settles it as check-in does - payouts and XP - except the
   * Organizer XP check-in earns, since no Organizer checked anyone in, and
   * the passport stamp, which needs a verified check-in (api#522).
   * `noShow` cancels it with no refund: the event has started, so the
   * cancellation policy refunds nothing, and what was paid stays put until
   * an admin moves it by hand.
   *
   * Each runs once. The write is a claim on a booking still open, so a
   * second click or a second admin changes nothing and is told so.
   */
  static async settleForReview(
    id: string,
    outcome: "attended" | "noShow",
    adminId: string,
  ) {
    const booking = await BookingRepo.findById(id);
    if (!booking) throw notFound("Booking");
    if (!booking.event?.reviewFlaggedAt) {
      throw new AppError("This booking's event is not flagged for review", 409);
    }

    const attended = outcome === "attended";
    if (!(await BookingRepo.settleForReview(id, attended))) {
      throw new AppError(
        attended
          ? "This booking is already settled, or was never paid"
          : "This booking is already settled",
        409,
      );
    }

    if (attended) {
      await this.afterStatusChange(booking, ItemBookingStatus.completed, {
        byReview: true,
      });
      await this.recordForPackage(
        adminId,
        "booking.checkedIn",
        booking.event.templateId,
        { bookingId: id, byReview: true },
      );
    } else {
      await this.afterStatusChange(booking, ItemBookingStatus.cancelled);
      await this.recordForPackage(
        adminId,
        "booking.cancelled",
        booking.event.templateId,
        { bookingId: id, noShow: true },
      );
      await NotificationService.create({
        userId: booking.userId,
        type: "BOOKING_NO_SHOW",
        title: "Marked as a no-show",
        message: `Your booking for ${booking.event.name} was marked as a no-show after the event, so it has been closed.`,
        metadata: { link: `/booking/${id}` },
      }).catch((e) =>
        console.error(`Failed to notify no-show for booking ${id}`, e),
      );
    }

    announceAdminQueueChanged();
    return BookingRepo.findById(id);
  }

  /**
   * Completes the bookings of events nobody was checked in to, 7 days after
   * they end, when no admin settled them (Owner, api#1000). Not one with a
   * reported problem, a bank dispute or an unsettled refund. Their payouts
   * still go through every check. No check-in or stamp follows from it.
   */
  static async completeUnattended(
    now: Date,
    from: Date,
    limit = 500,
    ids?: string[],
  ) {
    const before = new Date(now.getTime() - UNATTENDED_COMPLETES_AFTER_MS);
    let completed = 0;
    for (const { id } of await BookingRepo.findUnattended(
      from,
      before,
      limit,
      ids,
    )) {
      if (await PayoutEligibilityRepo.stopOn(id)) continue;
      const booking = await BookingRepo.findById(id);
      if (!booking) continue;
      if (!(await BookingRepo.completeUnattended(id, from, before))) continue;
      await this.afterStatusChange(booking, ItemBookingStatus.completed, {
        byReview: true,
      });
      completed++;
    }
    if (completed > 0) announceAdminQueueChanged();
    return completed;
  }

  // Host scans the booking QR at the door: mark checked-in AND immediately
  // settle the booking so the host (and all providers) receive their payout.
  // What follows is the same as updateStatus (status -> completed).
  static async checkInAndSettle(id: string, hostId: string) {
    const booking = await BookingRepo.findById(id);
    if (!booking) throw notFound("Booking");

    const isOrganizer = booking.event?.organizerId === hostId;
    const authorized =
      isOrganizer ||
      (booking.event
        ? await AppointmentAccess.canOnEvent(
            booking.event.id,
            hostId,
            "booking:check-in",
          )
        : false);
    if (!authorized) {
      throw new AppError(
        "Unauthorized — you are not the host of this event",
        403,
      );
    }

    // Don't release a payout for an unpaid/cancelled booking.
    if (["pending", "cancelled", "disputed"].includes(booking.status)) {
      throw new AppError("Booking is not confirmed/paid yet", 409);
    }

    // Already settled — idempotent, no re-payout.
    if (booking.status === ItemBookingStatus.completed) {
      return { booking, payoutTriggered: false, alreadySettled: true };
    }

    if (!(await BookingRepo.checkIn(id))) {
      // Someone else settled or cancelled it in the meantime.
      const now = await BookingRepo.findById(id);
      if (now?.status === ItemBookingStatus.completed) {
        return { booking: now, payoutTriggered: false, alreadySettled: true };
      }
      throw new AppError("Booking is not confirmed/paid yet", 409);
    }
    await this.afterStatusChange(booking, ItemBookingStatus.completed);
    await this.recordForPackage(
      hostId,
      "booking.checkedIn",
      booking.event?.templateId,
      { bookingId: id },
    );

    return { booking: await BookingRepo.findById(id), payoutTriggered: true };
  }

  static async confirmArrival(id: string, requesterId: string) {
    const booking = await BookingRepo.findById(id);
    if (!booking) throw notFound("Booking");
    if (booking.userId !== requesterId)
      throw new AppError("Only the client can confirm arrival", 403);
    const confirmed = await BookingRepo.confirmArrival(id);
    if (!confirmed) {
      throw new AppError("Booking cannot be confirmed at this stage", 409);
    }
    announceBookingChanged(booking.userId, booking.event?.organizerId);
    return confirmed;
  }

  // ─── FLOWS THAT LIVED IN THE CONTROLLER ───────────────────────────────────
  //
  // Three handlers held most of `booking.controller.ts`: a template booking, a
  // cancellation with refunds, and a payment confirmation. Each of them mixed
  // Stripe calls, escrow rows, emails, notifications and socket announcements
  // with the HTTP request they arrived on. They are here now, unchanged in
  // behaviour - see `docs/REDIS-PLAN.md` §0b.

  /**
   * Which of a package's lines one booking leaves out: what the person chose,
   * and what a departed Supplier took away. Shared by the price and the
   * booking, so both count the same lines.
   */
  private static packageExclusions(
    template: PublicTemplateWithOwners,
    input: PackageChoices,
  ) {
    // D5 (DEC-006): a line whose Supplier left takes no new booking. A
    // required one means the package can't be booked as advertised; an
    // optional one is left out, of the booking and of its price.
    // A venue is never optional (api#481), whatever an old row says.
    if (
      [
        ...template.templateAssets.filter((line) => !line.isOptional),
        ...template.templateServices.filter((line) => !line.isOptional),
        ...template.templateVenues,
      ].some(hasWithdrawn)
    ) {
      throw new BookingError(
        "This package is missing a Supplier it needs. It can be booked again once the Event Foxer replaces them.",
        409,
        PACKAGE_SUPPLIER_LEFT,
      );
    }
    // B9 (api#856): only optional gear and service lines can be left out.
    // Venue lines are alternatives the person chooses between; leaving out
    // every one is refused by the location check (VENUE_REQUIRED). Ids that
    // aren't lines of this package are ignored, as before.
    const required = (
      lines: { id: string; isOptional?: boolean }[],
      excluded: string[] | undefined,
    ) =>
      (excluded ?? []).some((id) =>
        lines.some((line) => line.id === id && !line.isOptional),
      );
    if (
      required(template.templateAssets, input.excludedAssetIds) ||
      required(template.templateServices, input.excludedServiceIds)
    ) {
      throw new BookingError(
        "This package can't be booked without its required items. Only optional items can be left out.",
        400,
        REQUIRED_ITEM_EXCLUDED,
      );
    }
    const withdrawnIds = (
      lines: { id: string; supplierWithdrawnAt?: Date | string | null }[],
    ) => lines.filter(hasWithdrawn).map((line) => line.id);
    const excludedAssetIds = [
      ...(input.excludedAssetIds ?? []),
      ...withdrawnIds(template.templateAssets),
    ];
    const excludedServiceIds = [
      ...(input.excludedServiceIds ?? []),
      ...withdrawnIds(template.templateServices),
    ];
    const excludedVenueIds = [
      ...(input.excludedVenueIds ?? []),
      ...withdrawnIds(template.templateVenues),
    ];
    return { excludedAssetIds, excludedServiceIds, excludedVenueIds };
  }

  /**
   * What a package costs for these dates and choices. A `per_day` package
   * (the default) costs its price for each day (`bookingDays`); a
   * `per_event` one costs it once, whatever the number of days (api#858).
   * `days` is how many times the price is charged. The Suppliers are paid
   * by their own rates, whatever the package sells for.
   */
  private static async pricePackage(
    template: PublicTemplateWithOwners,
    exclusions: Required<PackageChoices>,
    startAt: Date,
    endAt: Date,
  ) {
    const commissionPct = EventTemplateSvc.ownerCommissionPct(template);
    const days =
      template.billing === "per_event" ? 1 : bookingDays(startAt, endAt);
    try {
      const breakdown = await PricingSvc.calculatePackageBreakdown({
        template,
        commissionPct,
        exclusions,
        eventFoxerId: template.ownerId,
        startAt,
        endAt,
        billing: template.billing,
        eventPrice: template.eventPrice,
      });
      return { breakdown, commissionPct, days };
    } catch (e) {
      // Only the Event Foxer can fix it, so they are told (api#858).
      if (e instanceof PackagePriceTooLowError) {
        await PackageRepriceNoticeSvc.tellOwner(template, e, startAt, endAt);
      }
      throw e;
    }
  }

  /** The quote for a package: the same lines and total its booking stores. */
  private static packageQuote(
    breakdown: EventBreakdown,
    days: number,
    startAt: Date,
    endAt: Date,
    billing: PackageBilling = "per_day",
  ) {
    const all = breakdownTotals(breakdown);
    // A per-event price has its fees inside. What the Suppliers and fees take
    // of it would tell the customer the Event Foxer's margin.
    const totals =
      billing === "per_event"
        ? {
            totalAmount: all.totalAmount,
            itemsTotal: all.totalAmount,
            hostMarkupAmount: 0,
            platformFeeAmount: 0,
            processingFeeAmount: 0,
          }
        : all;
    const subtotal = new Prisma.Decimal(totals.totalAmount).minus(
      totals.platformFeeAmount,
    );
    return {
      ...buildPriceQuote({
        pricing: {
          itemsTotal: totals.itemsTotal,
          discountAmount: 0,
          voucherId: null,
          voucherCode: null,
          platformFeeAmount: totals.platformFeeAmount,
          totalAmount: totals.totalAmount,
        },
        currency: breakdown.currency,
        // A per-event package is charged once, like a one-time rate.
        billingRate: billing === "per_event" ? "one_time" : "daily",
        // Every line is a whole number of days, so this divides evenly
        // unless commission was rounded on the whole stay; it is for
        // display, and the totals are never rebuilt from it.
        unitPrice: subtotal.dividedBy(days),
        periods: days,
        startAt,
        endAt,
      }),
      hostMarkupAmount: totals.hostMarkupAmount,
      processingFeeAmount: totals.processingFeeAmount,
    };
  }

  /**
   * The price of a package for these dates and choices, before booking it
   * (api#850). `optionalItems` is what each optional line adds to the total
   * for the whole stay, fees included, so an app can show what leaving one
   * out saves. It answers the price only: whether the dates are free, the
   * booking window and the capacity are checked when booking.
   */
  static async previewPackagePrice(
    input: PackageChoices & { templateId: string; startAt: Date; endAt: Date },
  ) {
    const template = await EventTemplateSvc.getPublicTemplateWithItemOwners(
      input.templateId,
    );
    if (!template) {
      throw new BookingError("Template not found or not approved", 404);
    }
    const { startAt, endAt } = input;
    const chosen = this.packageExclusions(template, input);
    const everything = this.packageExclusions(template, {});
    const perEvent = template.billing === "per_event";
    const now = await this.pricePackage(template, chosen, startAt, endAt);
    // What the customer pays for each item. One price for the event covers
    // whatever is kept, so there leaving an item out saves nothing.
    const full = perEvent
      ? null
      : await PricingSvc.calculateEventBreakdown(
          template,
          now.commissionPct,
          everything,
          { eventFoxerId: template.ownerId, days: now.days },
        );
    const optional = new Set(
      [...template.templateAssets, ...template.templateServices]
        .filter((line) => line.isOptional)
        .map((line) => line.id),
    );
    const left = new Set(Object.values(chosen).flat());
    return {
      ...this.packageQuote(
        now.breakdown,
        now.days,
        startAt,
        endAt,
        template.billing,
      ),
      fullTotalAmount: full?.total ?? now.breakdown.total,
      optionalItems: (full
        ? full.lines
        : eventTemplateLines(template, everything)
      )
        .filter((line) => line.itemId && optional.has(line.itemId))
        .map((line) => ({
          id: line.itemId!,
          kind: line.kind,
          totalAmount: "lineTotal" in line ? line.lineTotal : 0,
          included: !left.has(line.itemId!),
        })),
    };
  }

  /**
   * Book directly from an approved template: create the event, the booking, and
   * one escrow row per included item.
   *
   * `totalAmount` is never taken from the client - it is computed from the
   * template's items, the host markup and the platform fee. See
   * `docs/adr/0001-host-markup-and-server-computed-event-total.md`.
   */
  static async bookFromTemplate(input: {
    userId: string;
    templateId: string;
    guestCount: number;
    startAt: Date;
    endAt: Date;
    excludedAssetIds?: string[];
    excludedServiceIds?: string[];
    excludedVenueIds?: string[];
    /** The total the person was shown; refused when it is no longer right. */
    quotedTotal?: number;
  }) {
    const template = await EventTemplateSvc.getPublicTemplateWithItemOwners(
      input.templateId,
    );
    if (!template) {
      throw new BookingError("Template not found or not approved", 404);
    }
    const { excludedAssetIds, excludedServiceIds, excludedVenueIds } =
      this.packageExclusions(template, input);
    // Before anything is created or reserved (api#675): a booking refused
    // for its window leaves no Event, reservation or payment behind.
    await this.assertBookingWindow(input.userId, template);
    if (
      !hasLocation(template.templateVenues, template.place, excludedVenueIds)
    ) {
      throw new BookingError(
        hasVenue(template.templateVenues)
          ? "A package is booked with its venue. Keep the venue to continue."
          : "This package has no venue or place yet, so it can't be booked.",
        409,
        VENUE_REQUIRED,
      );
    }

    if (template.maxAttendees) {
      // A spot held for someone on the waitlist counts as taken, unless it is
      // held for this citizen (api#865).
      const hasRoom = await WaitlistSvc.hasRoomFor(
        template.id,
        template.maxAttendees,
        input.userId,
      );
      if (!hasRoom) {
        throw new BookingError(
          "This event is at capacity. You can join the waitlist instead.",
          409,
          "AT_CAPACITY",
        );
      }
    }

    // The Event Foxer runs this event, so a day they marked themselves
    // unavailable can't be booked. Checked before the Event exists, so a
    // refusal leaves nothing behind.
    await assertFoxerNotBlocked(
      prisma,
      template.ownerId,
      input.startAt,
      input.endAt,
      "This Event Foxer isn't available on one of those days",
    );

    // The new price breakdown (#264 T8.1): Foxer prices + the EventFoxer's
    // commission + the FoxPassport fee per category + the processing fee.
    // The rate used is stored on the Event (T8.2), so this Event's price
    // never moves when the EventFoxer later changes their rate.
    // A per-day package booked over several days costs its price for each
    // day; a per-event package costs it once (api#858).
    const { breakdown, commissionPct, days } = await this.pricePackage(
      template,
      { excludedAssetIds, excludedServiceIds, excludedVenueIds },
      input.startAt,
      input.endAt,
    );
    assertQuotedTotal(input.quotedTotal, () =>
      this.packageQuote(
        breakdown,
        days,
        input.startAt,
        input.endAt,
        template.billing,
      ),
    );
    const {
      itemsTotal,
      hostMarkupAmount,
      platformFeeAmount,
      processingFeeAmount,
      totalAmount,
    } = breakdownTotals(breakdown);
    // Each priced line, by its template row, for the escrow rows below.
    const lineByRow = new Map(
      breakdown.lines.map((line) => [line.itemId, line] as const),
    );
    const snapshotFor = (rowId: string, fallbackPrice: unknown) => {
      const line = lineByRow.get(rowId);
      return line
        ? lineSnapshot(line)
        : { agreedPrice: fallbackPrice as Prisma.Decimal };
    };

    // ADR 0010: unmatched Suppliers must answer before checkout. The same
    // status and deadline are stored on their reservation lines below.
    const confirmationDeadline = new Date(
      Date.now() + this.CONFIRMATION_DEADLINE_HOURS * 60 * 60 * 1000,
    );
    const askFirst = (agreed: boolean) => AUTO_BOOK_MATCHED_ONLY && !agreed;
    const awaiting = {
      status: "pending_provider_confirmation" as const,
      confirmationDeadline,
    };
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    // Event, availability lock, Booking, escrow lines and the pending
    // invoice/payment are one database decision. A conflict or failed insert
    // rolls the entire booking back; no cleanup delete can be lost afterward.
    let made: {
      booking: Awaited<ReturnType<typeof BookingRepo.create>>;
      eventId: string;
    };
    try {
      made = await prisma.$transaction(async (tx) => {
        // The package may have been read before a Supplier left it (the
        // read above is cached): read the lines this booking commits again,
        // and hold them, so it never books someone who has just left.
        const stillIn = <T extends { id: string }>(rows: T[], out: string[]) =>
          rows.filter((row) => !out.includes(row.id)).map((row) => row.id);
        if (
          (await countWithdrawnLocked(tx, {
            assets: stillIn(template.templateAssets, excludedAssetIds),
            services: stillIn(template.templateServices, excludedServiceIds),
            venues: stillIn(template.templateVenues, excludedVenueIds),
          })) > 0
        ) {
          throw new BookingError(
            "A Supplier has just left this package. Look at it again, then book.",
            409,
            PACKAGE_SUPPLIER_LEFT,
          );
        }
        const event = await EventRepo.createFromTemplate(
          {
            templateId: template.id,
            clientId: input.userId,
            organizerId: template.ownerId,
            name: template.name,
            description: template.description ?? "",
            eventCategory: template.category,
            startAt: input.startAt,
            endAt: input.endAt,
            guestCount: input.guestCount,
            totalAmount,
            itemsTotal,
            hostMarkupAmount,
            platformFeeAmount,
            processingFeeAmount,
            commissionPct,
            feePolicyId: breakdown.feePolicyId ?? null,
            // Kept with the Event, so changing the package later never
            // reprices it (api#858).
            packageBilling: template.billing,
            packagePrice:
              template.billing === "per_event" ? template.eventPrice : null,
            requestStatus: "approved",
            eventStatus: "pending",
            targetCity: template.targetCity ?? undefined,
            targetState: template.targetState ?? undefined,
            targetCountry: template.targetCountry ?? undefined,
          },
          tx,
        );

        const dateRange = { start: input.startAt, end: input.endAt };
        const reservations: AvailabilityCheckItem[] = [
          ...template.templateAssets
            .filter(
              (ta) =>
                ta.assetId &&
                ta.asset?.ownerId &&
                !excludedAssetIds.includes(ta.id),
            )
            .map((ta) => ({
              kind: "asset" as const,
              itemId: ta.assetId!,
              dateRange,
              quantity: ta.quantity ?? 1,
            })),
          ...template.templateServices
            .filter(
              (ts) =>
                ts.serviceId &&
                ts.service?.ownerId &&
                !excludedServiceIds.includes(ts.id),
            )
            .map((ts) => ({
              kind: "service" as const,
              itemId: ts.serviceId!,
              dateRange,
              eventId: event.id,
            })),
          ...template.templateVenues
            .filter(
              (tv) =>
                tv.venueId &&
                tv.venue?.mayorId &&
                !excludedVenueIds.includes(tv.id),
            )
            .map((tv) => ({
              kind: "venue" as const,
              itemId: tv.venueId!,
              dateRange,
            })),
        ];
        await AvailabilitySvc.reserve(tx, reservations);

        const booking = await BookingRepo.create(
          {
            user: { connect: { id: input.userId } },
            event: { connect: { id: event.id } },
            guestCount: input.guestCount,
            totalAmount,
            hostMarkup: hostMarkupAmount,
            platformFee: platformFeeAmount,
            processingFee: processingFeeAmount,
            startAt: input.startAt,
            endAt: input.endAt,
            expiresAt,
          },
          tx,
        );

        // One escrow row per package line; all are inserted before this tx
        // commits, along with the reservation checks that protect their dates.
        const escrowRows = {
          // A line its Supplier left gets no row at all (D5): not even an
          // excluded one, which would still name them on this booking.
          assets: template.templateAssets
            .filter(
              (ta) => ta.assetId && ta.asset?.ownerId && !hasWithdrawn(ta),
            )
            .map((ta) => ({
              eventId: event.id,
              bookingId: booking.id,
              assetId: ta.assetId!,
              providerId: ta.asset!.ownerId,
              quantity: ta.quantity,
              ...snapshotFor(ta.id, ta.agreedPrice),
              included: !excludedAssetIds.includes(ta.id),
              ...(askFirst(hasAgreed(ta))
                ? awaiting
                : { status: "pending" as const }),
            })),
          services: template.templateServices
            .filter(
              (ts) => ts.serviceId && ts.service?.ownerId && !hasWithdrawn(ts),
            )
            .map((ts) => ({
              eventId: event.id,
              bookingId: booking.id,
              serviceId: ts.serviceId!,
              providerId: ts.service!.ownerId,
              ...snapshotFor(ts.id, ts.agreedPrice),
              included: !excludedServiceIds.includes(ts.id),
              ...(askFirst(hasAgreed(ts))
                ? awaiting
                : { status: "pending" as const }),
            })),
          venues: template.templateVenues
            .filter(
              (tv) => tv.venueId && tv.venue?.mayorId && !hasWithdrawn(tv),
            )
            .map((tv) => ({
              eventId: event.id,
              bookingId: booking.id,
              venueId: tv.venueId!,
              providerId: tv.venue!.mayorId,
              ...snapshotFor(tv.id, tv.agreedPrice),
              included: !excludedVenueIds.includes(tv.id),
              ...(askFirst(hasAgreed(tv))
                ? awaiting
                : {
                    status: hasAgreed(tv)
                      ? ("approved" as const)
                      : ("pending" as const),
                  }),
            })),
        };
        await EventRepo.createEscrowTransactions(tx, escrowRows);

        if (Number(totalAmount) > 0) {
          await PaymentSvc.createPayment(
            {
              bookingId: booking.id,
              amount: Number(totalAmount),
              currency: "PHP",
              method: "pending",
              paymentType: "full",
              expiresAt,
            },
            tx,
          );
        }

        return { booking, eventId: event.id };
      });
    } catch (err) {
      throw toPackageConflict(err);
    }
    const { booking, eventId } = made;
    await this.invalidateCaches();
    announceToUser(input.userId, "bookings");

    await this.recordForPackage(input.userId, "booking.created", template.id, {
      bookingId: booking.id,
      guestCount: input.guestCount,
      startAt: input.startAt,
    });
    // Each Supplier asked first is told, best effort: the request already
    // shows in its list of requests either way.
    const asked = [
      ...template.templateAssets
        .filter(
          (ta) =>
            ta.assetId &&
            ta.asset?.ownerId &&
            !excludedAssetIds.includes(ta.id) &&
            askFirst(hasAgreed(ta)),
        )
        .map((ta) => ({ to: ta.asset!.ownerId, item: ta.asset!.name })),
      ...template.templateServices
        .filter(
          (ts) =>
            ts.serviceId &&
            ts.service?.ownerId &&
            !excludedServiceIds.includes(ts.id) &&
            askFirst(hasAgreed(ts)),
        )
        .map((ts) => ({ to: ts.service!.ownerId, item: ts.service!.name })),
      ...template.templateVenues
        .filter(
          (tv) =>
            tv.venueId &&
            tv.venue?.mayorId &&
            !excludedVenueIds.includes(tv.id) &&
            askFirst(hasAgreed(tv)),
        )
        .map((tv) => ({ to: tv.venue!.mayorId, item: tv.venue!.name })),
    ];
    await Promise.all(
      asked.map((a) =>
        NotificationService.create({
          userId: a.to,
          type: "EVENT_ITEM_REQUEST",
          title: "A new event request",
          message: `${template.name} would like ${a.item} on ${input.startAt.toDateString()}. Confirm or decline within ${this.CONFIRMATION_DEADLINE_HOURS} hours.`,
          metadata: { eventId, bookingId: booking.id },
        }).catch((e) =>
          console.error(`Event request for booking ${booking.id} not sent`, e),
        ),
      ),
    );

    const finalBooking =
      Number(totalAmount) <= 0 && asked.length === 0
        ? await this.confirmFreeBooking(booking)
        : booking;

    // Booked: their place in line, and a spot held for them, are used up.
    await WaitlistSvc.booked(template.id, input.userId).catch((e) =>
      console.error(`Waitlist entry of booking ${booking.id} not cleared`, e),
    );

    // How many Suppliers must answer before the citizen can pay.
    return {
      booking: finalBooking,
      eventId,
      awaitingConfirmation: asked.length,
    };
  }

  // Ad-hoc marketplace items always require provider confirmation (Design
  // A — pre-attached items never do). 24 hours is a starting default, not
  // tuned against real provider response-time data yet.
  static readonly CONFIRMATION_DEADLINE_HOURS = 24;

  /**
   * Adds a marketplace-browsed asset or service to an existing, still-
   * `pending` booking, ahead of payment. Requires an Idempotency-Key
   * (double-click/retry protection — a different concern from
   * AvailabilitySvc's partial-unique-index business rule) and goes through
   * AvailabilitySvc.reserve inside the same transaction as the insert, same
   * as every other creation path. The resulting row starts at
   * `pending_provider_confirmation`, never `pending` — only
   * TransactionStatusSvc can move it from there (see that module for the
   * full transition table).
   */
  static async addAdHocItem(input: {
    bookingId: string;
    userId: string;
    kind: "asset" | "service";
    itemId: string;
    quantity?: number;
    idempotencyKey: string;
  }) {
    const claim = await IdempotencySvc.claim({
      endpoint: "POST /bookings/:id/items",
      idempotencyKey: input.idempotencyKey,
      requesterId: input.userId,
      bookingId: input.bookingId,
      requestPayload: {
        bookingId: input.bookingId,
        kind: input.kind,
        itemId: input.itemId,
        quantity: input.quantity ?? null,
      },
    });
    if (claim.status === "cached") return claim.responseBody;
    if (claim.status === "in_progress") {
      throw new BookingError(
        "A request with this idempotency key is already in progress",
        409,
      );
    }

    try {
      const result = await this.executeAddAdHocItem(input);
      await this.invalidateCaches();
      await IdempotencySvc.complete({
        endpoint: "POST /bookings/:id/items",
        idempotencyKey: input.idempotencyKey,
        executionToken: claim.executionToken,
        status: "succeeded",
        responseBody: result,
      });
      return result;
    } catch (err) {
      await IdempotencySvc.complete({
        endpoint: "POST /bookings/:id/items",
        idempotencyKey: input.idempotencyKey,
        executionToken: claim.executionToken,
        status: "failed",
      });
      throw err;
    }
  }

  /**
   * How an item added after booking is priced (#264 T7): with the Event's own
   * commission rate and the fee policy it was booked under, stored on the row
   * like a template line, so checkout charges what was quoted. A venue booked
   * on its own has no commission rate: its items pay FoxPassport's fee alone.
   * `feePolicyId` is undefined only for a price shown before any booking.
   */
  private static async adHocSnapshot(
    event: {
      commissionPct: Prisma.Decimal | null;
      feePolicyId: string | null | undefined;
    },
    line: Parameters<
      typeof PricingSvc.calculateEventBreakdownForLines
    >[0][number] & { kind: "asset" | "service"; category: string },
    agreedPrice: Prisma.Decimal,
  ) {
    if (event.commissionPct == null) {
      return PricingSvc.itemOnDirectBooking(
        line.kind,
        line.category,
        agreedPrice,
        event.feePolicyId ?? null,
      );
    }
    const breakdown = await PricingSvc.calculateEventBreakdownForLines(
      [line],
      commissionPctOf(event.commissionPct),
      { bookedUnder: event.feePolicyId },
    );
    return lineSnapshot(breakdown.lines[0]);
  }

  /**
   * What adding a listing to this Event costs: its own rate over the event's
   * dates (api#860, B8: hourly by hours, daily by days, one-time once, flat
   * gear once in all), with the commission and fees on the whole line. The
   * price shown before adding and the one stored both come from here.
   */
  private static async priceAddedItem(
    event: {
      startAt: Date;
      endAt: Date;
      commissionPct: Prisma.Decimal | null;
      feePolicyId: string | null | undefined;
    },
    kind: "asset" | "service",
    listing: {
      id: string;
      category: string;
      price: Prisma.Decimal;
      billingRate: BillingRate;
    },
    quantity: number,
  ) {
    const periods = calculateBillingPeriods(
      event.startAt,
      event.endAt,
      listing.billingRate,
    );
    const agreedPrice = listing.price
      .mul(billedQuantity(listing.billingRate, quantity))
      .mul(periods);
    assertLineFits(agreedPrice.toNumber());
    const line = {
      agreedPrice,
      billingRate: listing.billingRate,
      periods,
      ...(await this.adHocSnapshot(
        event,
        {
          kind,
          listingId: listing.id,
          category: listing.category,
          unitPrice: listing.price.mul(periods),
          quantity,
          billingRate: listing.billingRate,
        },
        agreedPrice,
      )),
    };
    return { line, charge: lineCharge(line) };
  }

  /**
   * What each listing would add to an unpaid booking's total, everything
   * included, so the customer sees the full price before adding it. A listing
   * that isn't offered now is left out. Whether it is free on the event's
   * dates is checked when it is added.
   */
  static async previewAddedItems(input: {
    bookingId: string;
    userId: string;
    kind: "asset" | "service";
    itemIds: string[];
    quantity?: number;
  }) {
    const booking = await prisma.booking.findUnique({
      where: { id: input.bookingId },
      include: { event: true },
    });
    if (!booking || booking.userId !== input.userId) {
      throw new BookingError("Booking not found", 404);
    }
    const quantity = input.kind === "asset" ? (input.quantity ?? 1) : 1;
    const listings = await this.listingsToPrice(input.kind, input.itemIds);
    return {
      totalAmount: booking.totalAmount.toNumber(),
      items: await Promise.all(
        listings.map(async (listing) => {
          const { charge } = await this.priceAddedItem(
            booking.event,
            input.kind,
            listing,
            quantity,
          );
          return {
            itemId: listing.id,
            currency: listing.currency,
            amount: charge.toNumber(),
            newTotalAmount: booking.totalAmount.add(charge).toNumber(),
          };
        }),
      ),
    };
  }

  /**
   * What each listing would add to a package that isn't booked yet, everything
   * included: the Event Foxer's commission and the fees in force now. Without
   * dates it is for one of the listing's own units (a day, an hour, once), as
   * its price is shown.
   */
  static async previewPackageExtras(input: {
    templateId: string;
    kind: "asset" | "service";
    itemIds: string[];
    startAt?: Date;
    endAt?: Date;
  }) {
    const template = await EventTemplateSvc.getPublicTemplateWithItemOwners(
      input.templateId,
    );
    if (!template) {
      throw new BookingError("Template not found or not approved", 404);
    }
    const { startAt, endAt } = input;
    const listings = await this.listingsToPrice(input.kind, input.itemIds);
    const event = {
      startAt: startAt ?? new Date(0),
      endAt: endAt ?? new Date(0),
      commissionPct: new Prisma.Decimal(
        EventTemplateSvc.ownerCommissionPct(template),
      ),
      feePolicyId: undefined,
    };
    return {
      items: await Promise.all(
        listings.map(async (listing) => {
          const { charge } = await this.priceAddedItem(
            event,
            input.kind,
            // One unit costs the listing's price once.
            startAt && endAt
              ? listing
              : { ...listing, billingRate: "one_time" as const },
            1,
          );
          return {
            itemId: listing.id,
            currency: listing.currency,
            billingRate: listing.billingRate,
            amount: charge.toNumber(),
          };
        }),
      ),
    };
  }

  /** The listings among `itemIds` that can be added to a booking now. */
  private static async listingsToPrice(
    kind: "asset" | "service",
    itemIds: string[],
  ) {
    const select = {
      id: true,
      category: true,
      price: true,
      billingRate: true,
      currency: true,
    } as const;
    const id = { in: itemIds };
    return kind === "asset"
      ? prisma.asset.findMany({
          where: {
            id,
            deletedAt: null,
            status: { in: ["available", "reserved"] },
          },
          select,
        })
      : prisma.service.findMany({
          where: { id, deletedAt: null, status: "available" },
          select,
        });
  }

  private static async executeAddAdHocItem(input: {
    bookingId: string;
    userId: string;
    kind: "asset" | "service";
    itemId: string;
    quantity?: number;
  }) {
    const booking = await prisma.booking.findUnique({
      where: { id: input.bookingId },
      include: { event: true },
    });
    if (!booking) throw new BookingError("Booking not found", 404);
    if (booking.userId !== input.userId) {
      throw new BookingError(
        "Unauthorized: only the booking owner can add items to it",
        403,
      );
    }
    if (booking.status !== BookingStatus.pending) {
      throw new BookingError(
        "Items can only be added while the booking is still pending payment",
        400,
      );
    }
    if (booking.expiresAt && booking.expiresAt < new Date()) {
      throw new BookingError("This booking has expired", 400);
    }

    const dateRange = {
      start: booking.event.startAt,
      end: booking.event.endAt,
    };
    const confirmationDeadline = new Date(
      Date.now() + this.CONFIRMATION_DEADLINE_HOURS * 60 * 60 * 1000,
    );

    try {
      return await prisma.$transaction(
        async (tx) => {
          // The booking before its listings, as checkout and a Supplier swap, and
          // still unpaid: nothing is added to one that just closed (api#930).
          await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${booking.id} FOR UPDATE`;
          const now = await tx.booking.findUnique({
            where: { id: booking.id },
            select: { status: true },
          });
          if (now?.status !== BookingStatus.pending) {
            throw new BookingError(
              "Items can only be added while the booking is still pending payment",
              400,
            );
          }
          await AvailabilitySvc.reserve(tx, [
            {
              kind: input.kind,
              itemId: input.itemId,
              dateRange,
              eventId: booking.eventId,
              quantity:
                input.kind === "asset" ? (input.quantity ?? 1) : undefined,
            },
          ]);

          if (input.kind === "asset") {
            const asset = await tx.asset.findUnique({
              where: { id: input.itemId },
            });
            if (!asset || asset.deletedAt) {
              throw new BookingError("Asset not found or unavailable", 404);
            }
            // Only gear its owner offers right now (`reserved` stays live).
            if (asset.status !== "available" && asset.status !== "reserved") {
              throw new BookingError(
                "This item isn't currently offered",
                409,
                "LISTING_UNAVAILABLE",
              );
            }
            const quantity = input.quantity ?? 1;
            const { line } = await this.priceAddedItem(
              booking.event,
              "asset",
              asset,
              quantity,
            );
            await moveAddedItem(tx, booking, line, "in");
            return tx.eventAssetTransaction.create({
              data: {
                eventId: booking.eventId,
                bookingId: booking.id,
                assetId: asset.id,
                providerId: asset.ownerId,
                quantity,
                ...line,
                inTotal: true,
                currency: asset.currency,
                status: "pending_provider_confirmation",
                confirmationDeadline,
                included: true,
              },
            });
          }

          const service = await tx.service.findUnique({
            where: { id: input.itemId },
          });
          if (!service || service.deletedAt) {
            throw new BookingError("Service not found or unavailable", 404);
          }
          // A paused, archived or unapproved service can't be added.
          if (service.status !== "available") {
            throw new BookingError(
              "This service isn't currently offered",
              409,
              "LISTING_UNAVAILABLE",
            );
          }
          const { line } = await this.priceAddedItem(
            booking.event,
            "service",
            service,
            1,
          );
          await moveAddedItem(tx, booking, line, "in");
          return tx.eventServiceTransaction.create({
            data: {
              eventId: booking.eventId,
              bookingId: booking.id,
              serviceId: service.id,
              providerId: service.ownerId,
              ...line,
              inTotal: true,
              currency: service.currency,
              status: "pending_provider_confirmation",
              confirmationDeadline,
              included: true,
            },
          });
        },
        // May close a payment opened for the old total, at Stripe.
        { timeout: 20000 },
      );
    } catch (err) {
      if (err instanceof AvailabilityConflictError) {
        throw new BookingError(err.message, 409, "AVAILABILITY_CONFLICT");
      }
      throw err;
    }
  }

  /**
   * A citizen cancels: cancel the pending payments, refund the completed ones
   * according to whichever cancellation policy applies, and cancel the booking.
   *
   * The policy is the template's, or failing that the first booked venue's, or
   * failing that the first booked service's - the order the controller used.
   */
  static async cancelWithRefunds(id: string, requesterId: string) {
    const booking = await BookingRepo.findForCancellation(id);
    if (!booking) throw notFound("Booking");
    if (booking.userId !== requesterId) throw new AppError("Unauthorized", 403);
    if (booking.status === "cancelled")
      throw new AppError("Booking is already cancelled", 409);
    if (booking.status === "completed")
      throw new AppError("Booking is already completed", 409);

    const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
      apiVersion: "2025-08-27.basil",
    });

    // Stops here before any payment is closed, if it has started.
    let terms = await this.cancellationTerms(booking);

    const bookingPayments = await PaymentRepo.getBookingPayments(id);
    // One partly refunded by an earlier change still holds the rest.
    const completedPayments = bookingPayments.filter((p) =>
      RefundSvc.isRefundable(p),
    );
    const pendingPayments = bookingPayments.filter(
      (p) => p.status === PaymentStatus.pending,
    );

    for (const payment of pendingPayments) {
      if (payment.providerReference?.startsWith("pi_")) {
        try {
          await stripe.paymentIntents.cancel(payment.providerReference);
        } catch {
          // fall through
        }
      }
    }
    const closePending = async () => {
      for (const p of pendingPayments) {
        await BookingRepo.markPaymentCancelled(p.id);
      }
    };

    const eventName = booking.event?.name ?? "Unknown Event";
    const userEmail = booking.user?.email;

    // Nothing was paid: its Suppliers' dates open again (api#539). A payment
    // that landed meanwhile is refunded below instead (api#953).
    if (
      completedPayments.length === 0 &&
      (await BookingRepo.cancelUnpaid(id))
    ) {
      await closePending();
      const updated = await BookingRepo.cancel(id);
      await EventRequestSvc.syncStatusFromBookings(booking.eventId);
      await this.recordForPackage(
        requesterId,
        "booking.cancelled",
        booking.event?.templateId,
        { bookingId: id },
      );
      PromotionSvc.releaseRedemption({ eventId: booking.eventId }).catch((e) =>
        console.error(
          `Failed to release voucher redemption for event ${booking.eventId}`,
          e,
        ),
      );

      if (userEmail) {
        sendBookingCancelledEmail({
          to: userEmail,
          eventName,
          bookingId: id,
          startDate: booking.startAt?.toISOString() ?? "N/A",
          totalPaid: "PHP 0.00",
          refundAmount: "PHP 0.00",
          refundStatus: "No payment was collected",
        });
      }

      this.notifyBookingCancelled(booking, eventName, id);

      // Moves the guest's bookings, the host's, and the admin Bookings tab.
      // No `disputes` emit: nothing was paid, so no refund row was written.
      announceToUser(booking.userId, "bookings");
      announceToUser(booking.event?.organizerId, "bookings");
      announceToAdmins("bookings");

      await this.notifyWaitlist(booking.event?.templateId);

      return { booking: updated, refunds: [] as Refund[] };
    }

    // The cancellation wins before any money moves, as for gear and services:
    // a second cancel at the same moment, or a check-in that completed the
    // booking, loses here and refunds nothing (api#670, audit INT-05). What is
    // owed is recorded in the same transaction, from the payments as they are
    // once the booking is held: a change may have just been applied (api#851).
    const owed: Refund[] = [];
    let paidPayments = completedPayments;
    const giveBack = async (tx: AppTransactionClient) => {
      const { fullRefund, refundPercent, reason } = terms;
      paidPayments = (
        await PaymentRepo.getBookingPayments(id, undefined, tx)
      ).filter((p) => RefundSvc.isRefundable(p));
      // An admin's refund recorded meanwhile is counted too (api#930).
      await PaymentRepo.lockPayments(
        paidPayments.map((p) => p.id),
        tx,
      );
      // What already went back (a change's difference) is not refunded twice.
      const alreadyRefunded = await RefundSvc.refundedByPayment(
        paidPayments.map((p) => p.id),
        tx,
      );
      const share = fullRefund
        ? null
        : await RefundSvc.bookedShare({ bookingId: id }, tx);
      for (const payment of paidPayments) {
        const amount = RefundSvc.refundFor(
          payment.amount,
          alreadyRefunded.get(payment.id),
          refundPercent,
          share,
        );
        const intent = payment.providerReference;
        if (amount.gt(0) && intent?.startsWith("pi_")) {
          owed.push(
            await queueRefund(tx, {
              target: { bookingId: id },
              paymentId: payment.id,
              intent,
              amount,
              reason,
              // One cancellation refunds a payment once (api#670).
              sendKey: `booking-cancel-${id}-${payment.id}`,
            }),
          );
          continue;
        }
        owed.push(
          await tx.refund.create({
            data: {
              bookingId: id,
              paymentId: payment.id,
              amount,
              reason,
              // Stripe can't send back money that didn't come through it: the
              // row keeps what is owed on record.
              status: amount.gt(0)
                ? RefundStatus.pending
                : RefundStatus.succeeded,
            },
          }),
        );
      }
    };
    const updated = await BookingRepo.claimPaidCancellation(
      id,
      giveBack,
      // Its date may have moved since it was read (api#953).
      async (tx) => {
        const held = await BookingRepo.findForCancellation(id, tx);
        if (held) terms = await this.cancellationTerms(held, tx);
      },
    );
    if (!updated) {
      throw new AppError(
        "This booking was already cancelled or completed.",
        409,
        "CANCEL_LOST",
      );
    }
    await closePending();
    await voidOpenChanges("booking", id);
    const refunds = await sendRefunds(owed);
    await bookingCache.invalidateAll();

    // Its venue, gear and service dates opened again with the claim above
    // (api#545).
    await EventRequestSvc.syncStatusFromBookings(booking.eventId);
    await this.recordForPackage(
      requesterId,
      "booking.cancelled",
      booking.event?.templateId,
      { bookingId: id, refunded: refunds.length > 0 },
    );
    PromotionSvc.releaseRedemption({ eventId: booking.eventId }).catch((e) =>
      console.error(
        `Failed to release voucher redemption for event ${booking.eventId}`,
        e,
      ),
    );

    const totalPaid = paidPayments.reduce(
      (sum, p) => sum.add(p.amount),
      new Prisma.Decimal(0),
    );
    const totalRefunded = refunds.reduce(
      (sum, r) => sum.add(r.amount ?? 0),
      new Prisma.Decimal(0),
    );

    if (userEmail) {
      sendBookingCancelledEmail({
        to: userEmail,
        eventName,
        bookingId: id,
        startDate: booking.startAt?.toISOString() ?? "N/A",
        totalPaid: formatCurrency(totalPaid),
        refundAmount: formatCurrency(totalRefunded),
        refundStatus:
          paidPayments.length === 0
            ? "No payment was collected"
            : refunds.some((r) => r.status === RefundStatus.failed)
              ? "Some refunds failed — contact support"
              : refunds.some((r) => r.status === RefundStatus.pending)
                ? "On its way"
                : "Processed successfully",
      });
    }

    this.notifyBookingCancelled(booking, eventName, id);

    // As above, plus the refund rows this branch just wrote, which are what the
    // admin Disputes and Refunds tables are listing.
    announceToUser(booking.userId, "bookings");
    announceToUser(booking.event?.organizerId, "bookings");
    announceToAdmins("bookings");
    if (refunds.length > 0) announceToAdmins("disputes");

    await this.notifyWaitlist(booking.event?.templateId);

    return { booking: updated, refunds };
  }

  /** What cancelling this booking now gives back, and why. */
  private static async cancellationTerms(
    booking: NonNullable<
      Awaited<ReturnType<typeof BookingRepo.findForCancellation>>
    >,
    db?: AppTransactionClient,
  ) {
    const policy = agreedPolicy(
      booking.cancellationPolicySnapshot,
      booking.event.template?.cancellationPolicy ??
        booking.event.venueTransactions?.[0]?.venue?.cancellationPolicy ??
        booking.event.serviceTransactions?.[0]?.service?.cancellationPolicy,
    );
    const computed = RefundSvc.computeRefund(booking.startAt, policy);
    if (computed.hoursUntilEvent <= 0) {
      throw new BookingError(
        "Event has already started — cancellation is no longer allowed",
        400,
      );
    }
    // A Supplier that was not replaced by its deadline refunds in full,
    // whatever the policy says (ADR 0010 decision 2).
    const fullRefund = await EventConflictSvc.fullRefundDue(
      booking.eventId,
      new Date(),
      db,
    );
    const policyName = policy?.name ?? null;
    return {
      fullRefund,
      refundPercent: fullRefund ? 100 : computed.refundPercent,
      reason: fullRefund
        ? "Full refund: a Supplier was not replaced within its deadline"
        : policyName
          ? `Policy: ${policyName} — ${computed.reason}`
          : computed.reason,
    };
  }

  /** A cancelled booking may have freed a seat someone is queued for. */
  private static async notifyWaitlist(templateId: string | null | undefined) {
    if (!templateId) return;
    try {
      await WaitlistSvc.offerOpenSpots(templateId);
    } catch (err) {
      console.error("Failed to notify waitlist after cancellation:", err);
    }
  }

  /**
   * In-app notifications mirroring the booking-cancelled email: the guest who
   * booked, and the host or organizer. Everyone on its guest list is told too.
   */
  private static notifyBookingCancelled(
    booking: {
      startAt?: Date | null;
      user?: { id: string } | null;
      event?: {
        host?: { id: string } | null;
        organizerId?: string | null;
      } | null;
    } | null,
    eventName: string,
    bookingId: string,
  ) {
    const guestId = booking?.user?.id;
    const hostId = booking?.event?.host?.id ?? booking?.event?.organizerId;

    void tellGuestsCancelled(bookingId, eventName, booking?.startAt);

    if (guestId) {
      NotificationService.create({
        userId: guestId,
        type: "BOOKING_CANCELLED",
        title: "Booking cancelled",
        message: `Your booking for ${eventName} has been cancelled.`,
        metadata: { link: bookingLink(bookingId) },
      }).catch((e) => console.error("Failed to create guest notification", e));
    }

    if (hostId && hostId !== guestId) {
      NotificationService.create({
        userId: hostId,
        type: "BOOKING_CANCELLED",
        title: "Booking cancelled",
        message: `The booking for ${eventName} has been cancelled.`,
        metadata: { link: bookingLink(bookingId) },
      }).catch((e) => console.error("Failed to create host notification", e));
    }
  }

  /**
   * The client reports a completed Stripe payment - after Stripe Elements
   * confirms it client-side and redirects back with the PaymentIntent id,
   * so the success page can show "paid" at once rather than waiting on
   * `PaymentSvc.settleSucceededIntent`, the webhook path that would
   * otherwise confirm it a few seconds later.
   *
   * Nothing here is taken on the client's word: this used to mark *any*
   * booking paid from a client-supplied `{ amount, transactionId }` with no
   * check that the transaction was real or that the caller owned the
   * booking. It now requires the caller to be the booking's own client (or
   * an admin), and retrieves the PaymentIntent from Stripe itself to check
   * it actually succeeded and was created for this booking
   * (`PaymentSvc.createPaymentIntent` is the only place that mints one, and
   * it always stamps `metadata.bookingId`) before trusting anything about
   * it, including its amount.
   *
   * Three shapes arrive here once verified: the transaction already exists
   * (Stripe retried, or the client did), there is a pending payment to
   * complete, or there is neither and the payment has to be created
   * outright. Keeping them apart is what avoids a unique-constraint
   * collision on `transactionId` and preserves the deposit -> full payment
   * transition.
   */
  static async confirmPayment(
    bookingId: string,
    input: { amount: number; method: string; transactionId: string },
    viewer: { userId: string; email?: string; systemRole?: string },
  ) {
    const bookingRow = await BookingRepo.findById(bookingId);
    if (!bookingRow) throw notFound("Booking");
    if (
      bookingRow.userId !== viewer.userId &&
      !can(viewer.systemRole, "bookings:read:all")
    ) {
      throw new AppError("Unauthorized", 403);
    }

    if (
      input.method !== "stripe" &&
      !String(input.transactionId).startsWith("pi_")
    ) {
      throw new AppError("Unsupported payment method", 400);
    }
    const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
      apiVersion: "2025-08-27.basil",
    });
    let paymentIntent: Stripe.PaymentIntent;
    try {
      paymentIntent = await stripe.paymentIntents.retrieve(input.transactionId);
    } catch {
      throw new AppError("Could not verify this payment with Stripe", 502);
    }
    if (paymentIntent.status !== "succeeded") {
      throw new AppError("This payment has not succeeded at Stripe", 409);
    }
    if (paymentIntent.metadata.bookingId !== bookingId) {
      throw new AppError("This payment was not made for this booking", 403);
    }
    // Cancelled before it landed: all of it goes back (api#964).
    const late = await LatePaymentSvc.giveBack(
      "event",
      bookingId,
      paymentIntent,
    );
    if (late === "refunded") throw paidTooLate();
    if (late) throw new AppError("This booking was cancelled", 409);
    // Short or in another currency: the money is kept, the booking is not
    // confirmed, and a person decides (api#559).
    const shortfall = await PaymentSvc.intentShortfall(
      bookingId,
      paymentIntent,
    );
    if (shortfall) {
      await PaymentSvc.recordShortPayment(bookingId, paymentIntent);
      console.error(
        "[PAYMENT-ATTENTION] Booking payment does not cover the booking",
        { bookingId, paymentIntentId: paymentIntent.id, reason: shortfall },
      );
      throw new AppError("This payment does not cover the booking", 409);
    }
    const verifiedAmount = fromStripeAmount(
      paymentIntent.amount,
      paymentIntent.currency,
    );
    const verifiedCurrency = paymentIntent.currency.toUpperCase();

    const payments = await PaymentSvc.getBookingPayments(bookingId);
    const pendingPayment = payments.find(
      (p) => p.status === PaymentStatus.pending,
    );
    const existingTransaction = payments.find(
      (p) => p.providerReference === input.transactionId,
    );

    let payment;

    if (existingTransaction) {
      if (existingTransaction.status !== PaymentStatus.paid) {
        await PaymentSvc.updatePayment(existingTransaction.id, {
          paymentStatus: PaymentStatus.paid,
        });
      }

      await this.linkStripePayment(bookingId, input.transactionId);
      payment = await PaymentSvc.getPaymentById(existingTransaction.id);
    } else if (pendingPayment) {
      // mark pending payment as completed
      await PaymentSvc.updatePayment(pendingPayment.id, {
        paymentStatus: PaymentStatus.paid,
      });
      // The transaction id Stripe itself confirmed above.
      await BookingRepo.setPaymentTransaction(pendingPayment.id, {
        transactionId: input.transactionId,
        method: "stripe",
      });
      await this.linkStripePayment(bookingId, input.transactionId);
      // Re-fetch payment so the included booking reflects the updated
      // stripePaymentId
      payment = await PaymentSvc.getPaymentById(pendingPayment.id);
    } else {
      // No pending payment found — create a fresh completed payment record.
      // Amount and currency come from Stripe, not the client's report of them.
      payment = await PaymentSvc.createPayment({
        bookingId,
        amount: verifiedAmount,
        currency: verifiedCurrency,
        method: "stripe",
        paymentType: "full",
        paymentStatus: PaymentStatus.paid,
        transactionId: input.transactionId,
      });

      await this.linkStripePayment(bookingId, input.transactionId);
      // Ensure returned payment includes latest booking data
      payment = await PaymentSvc.getPaymentById(payment.id);
    }

    // Paid, so no longer a payment under way; then confirm the booking and
    // approve its lines, from whichever branch recorded the payment (the
    // fresh-payment branch confirmed nothing before). Idempotent with the
    // webhook's own settlement (api#562).
    await PaymentSvc.paymentIntentPaid(bookingId, input.transactionId);
    await PaymentSvc.settleBooking(bookingId);
    // Cancelled since it was looked at above.
    if (await LatePaymentSvc.giveBack("event", bookingId, paymentIntent)) {
      throw paidTooLate();
    }

    // No bump here: every write above went through `PaymentRepo` or
    // `BookingRepo`, both of which retire the cache before they return. That
    // ordering is what makes the read below safe, and it is the reason the
    // invalidation moved to the write - this is the one place a stale answer is
    // worst, and it used to depend on remembering a line.
    const booking = await this.getBookingById(bookingId);

    // Record the voucher redemption once payment actually clears — mirrors
    // AssetBookingSvc/ServiceBookingSvc's confirmPayment. Only ever set by
    // the direct-venue-booking path (Event.voucherId's schema comment), so
    // this is a no-op for every template-based Event booking.
    if (booking.eventId) {
      prisma.event
        .findUnique({
          where: { id: booking.eventId },
          select: { voucherId: true, discountAmount: true },
        })
        .then((event) => {
          if (!event?.voucherId || event.discountAmount.toNumber() <= 0) return;
          return prisma.voucherRedemption.create({
            data: {
              voucherId: event.voucherId,
              userId: viewer.userId,
              eventId: booking.eventId!,
              discountAmount: event.discountAmount,
            },
          });
        })
        .catch((e) =>
          console.error(
            `Failed to record voucher redemption for booking ${bookingId}`,
            e,
          ),
        );
    }

    const eventHostId = booking.event?.host?.id as string | undefined;
    announceToUser(viewer.userId, "bookings");
    if (eventHostId && eventHostId !== viewer.userId)
      announceToUser(eventHostId, "bookings");
    announceToAdmins("bookings");

    return { booking, payment };
  }

  /** Idempotent, and never fatal: the payment itself is already recorded. */
  private static async linkStripePayment(
    bookingId: string,
    transactionId: string,
  ) {
    try {
      await BookingRepo.setStripePaymentId(bookingId, transactionId);
    } catch (err) {
      console.error(
        "Failed to set booking.stripePaymentId during confirmBooking:",
        err,
      );
    }
  }

  /** The organiser id — or a delegated event organizer — authorises a scan. */
  static async checkInByTicketCode(ticketCode: string, hostId: string) {
    const booking = await BookingRepo.findByTicketCode(ticketCode);
    if (!booking) throw new BookingError("Invalid ticket code", 404);

    const isOrganizer = booking.event?.organizerId === hostId;
    const authorized =
      isOrganizer ||
      (booking.event
        ? await AppointmentAccess.canOnEvent(
            booking.event.id,
            hostId,
            "booking:check-in",
          )
        : false);
    if (!authorized) {
      throw new BookingError(
        "Unauthorized — you are not the host of this event",
        403,
      );
    }

    // Checking in releases the payout, so only around the event (api#597).
    assertDoorOpen(booking);

    const result = await this.checkInAndSettle(booking.id, hostId);
    // The booker is in, so a later scan of their personal QR says so (api#605).
    await BookingRepo.markBookerCheckedIn(booking.id);
    return result;
  }

  /** Host or a delegated event organizer scans a guest's QR at the door. */
  static async checkInAttendeeByTicketCode(ticketCode: string, hostId: string) {
    const attendee =
      await BookingRepo.findAttendeeByTicketCodeForCheckIn(ticketCode);
    if (!attendee) throw new BookingError("Invalid ticket code", 404);

    const isOrganizer = attendee.booking.event?.organizerId === hostId;
    const authorized =
      isOrganizer ||
      (attendee.booking.event
        ? await AppointmentAccess.canOnEvent(
            attendee.booking.event.id,
            hostId,
            "booking:check-in",
          )
        : false);
    if (!authorized) {
      throw new BookingError(
        "Unauthorized — you are not the host of this event",
        403,
      );
    }

    // A guest gets in only on a paid booking, as the booking's own code does,
    // and only around the event: a cancelled booking's code, or an old one on
    // another day, is refused.
    assertDoorOpen(attendee.booking);

    if (attendee.checkedIn) {
      throw new BookingError("Attendee already checked in", 409);
    }

    const updated = await BookingRepo.markAttendeeCheckedIn(attendee.id);
    if (!updated) {
      throw new BookingError("Attendee already checked in", 409);
    }
    const { default: PassportSvc } =
      await import("../passport/passport.service");
    await PassportSvc.stampGuests(attendee.booking.id);

    // The host's door list and the guest's own booking both show this. No admin
    // emit: the admin Bookings tab lists bookings, not attendees.
    announceToUser(hostId, "bookings");
    announceToUser(attendee.booking.userId, "bookings");

    return updated;
  }
}
