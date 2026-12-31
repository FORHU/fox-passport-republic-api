import PlaceAccessSvc from "../place/place-access.service";
import Stripe from "stripe";
import { stampEventLinePolicies } from "../cancellation-policy/agreed-policy";
import {
  BillingRate,
  PaymentStatus,
  Prisma,
  Refund,
  type PackageBilling,
} from "@prisma/client";
import { prisma } from "../../utils/prisma";
import {
  bookingLink,
  providerRequestsLink,
} from "../../utils/notification-links";
import { STRIPE_SECRET_KEY } from "../../config";
import {
  billedQuantity,
  calculateBillingPeriods,
  toStripeCents,
} from "../../utils/pricing";
import { swapRefundKey } from "../payment/replaced-lines";
import PaymentRepo from "../payment/payment.repository";
import RefundSvc from "../refund/refund.service";
import { lineRoom } from "../refund/refund-room";
import { queueRefund, sendRefunds } from "../refund/refund-outbox";
import type { AppTransactionClient } from "../../utils/prisma";
import { AppError, notFound } from "../../utils/errors";
import NotificationSvc from "../notifications/user-notification.service";
import PricingSvc from "../pricing/pricing.service";
import { commissionPctOf, lineSnapshot } from "../pricing/event-breakdown";
import {
  PackagePriceTooLowError,
  settlePackagePrice,
} from "../pricing/package-price";
import AvailabilitySvc from "../availability/availability.service";
import { AvailabilityConflictError } from "../availability/availability.types";
import EventConflictSvc, {
  eventLink,
  type ConflictKind,
} from "./event-conflict.service";
import { acceptedMatchListings } from "../event-template/template-partners";
import EventRescheduleSvc from "./event-reschedule.service";
import SavedCardsSvc from "../payment/saved-cards.service";

/**
 * Replacing a Supplier on a booked event (ADR 0010). The Event Foxer proposes
 * a listing of the same kind and category for a line that needs replacing;
 * nothing changes until the citizen accepts. On acceptance the new line is
 * added awaiting its Supplier's confirmation, like any item added to a
 * booking, and the old line is let go. A partner's line (an approved venue
 * affiliation, or a template match the Supplier accepted) is booked at once.
 *
 * An unpaid booking's checkout charges the new total by itself. A paid one
 * settles the difference, as edit requests do for direct bookings (0003): a
 * higher total is paid before the swap applies, a lower one is refunded.
 */

/** How long the citizen has to answer a proposal. */
export const PROPOSAL_HOURS = 48;
/** How long the new Supplier has to confirm (as for any added item). */
const CONFIRM_HOURS = 24;
const LIVE = ["pending", "pending_provider_confirmation", "approved"];
/** Bookings a Supplier can still be replaced on: unpaid, or paid and to come. */
const EDITABLE = ["pending", "confirmed"];
/** The sweep of paid, unsettled changes reads at most this many rows a run. */
const SETTLE_SWEEP_PAGE_SIZE = 50;
const SETTLE_SWEEP_PAGES = 20;

let stripeClient: Stripe | null = null;
const stripe = () =>
  (stripeClient ??= new Stripe(STRIPE_SECRET_KEY || "", {
    apiVersion: "2025-08-27.basil",
  }));

export class BookingNotEditableError extends AppError {
  constructor() {
    super(
      "This booking can no longer be changed.",
      409,
      "BOOKING_NOT_EDITABLE",
    );
  }
}

/** A listing that could replace a line, with what it would cost. */
export interface ReplacementCandidate {
  itemId: string;
  name: string;
  supplierName: string;
  category: string;
  /** The Supplier's price for the line (before the host's commission and fees). */
  price: Prisma.Decimal;
  /**
   * Set when the line replaced is an item added to a booking (api#911): the
   * replacement is priced by its own rate over the event's time, as adding it
   * would be (api#860), and its line keeps this rate and these periods.
   */
  billing?: { billingRate: BillingRate; periods: number };
  /**
   * The Supplier already works with this Event Foxer: a venue affiliation
   * its Mayor approved, or a template match the Supplier accepted. Listed
   * first, and booked without asking the Supplier to confirm.
   */
  partner: boolean;
  /** Where the listing is, when its owner saved a location (api#653). */
  lat?: number | null;
  lng?: number | null;
  /** Straight-line km from the event's venue; null when either is unknown. */
  distanceKm?: number | null;
}

/** The radius suggestions are limited to, unless the host asks wider. */
export const DEFAULT_REPLACEMENT_RADIUS_KM = 10;

/** How many replacements are offered at a time. */
const SHOWN = 20;
/** Listings beyond the radius whose dates are checked, only to count them. */
const OUTSIDE_CHECKED = 100;
/** Date checks run side by side; each holds a database connection. */
const CHECKED_AT_ONCE = 5;

/** Straight-line distance in km between two coordinates. */
export function distanceKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) *
      Math.cos(rad(b.lat)) *
      Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

/** Partners first, then cheapest first. */
const partnersFirst = (a: ReplacementCandidate, b: ReplacementCandidate) =>
  a.partner === b.partner ? a.price.comparedTo(b.price) : a.partner ? -1 : 1;

interface LineRow {
  id: string;
  eventId: string;
  bookingId: string | null;
  status: string;
  quantity: number;
  /** The periods an added item was charged for (api#860); null otherwise. */
  periods: number | null;
  /** An added item: whether the booking's totals count it (null: older). */
  inTotal: boolean | null;
  /** The line's full charge as booked: the Supplier's price plus fees. */
  charge: Prisma.Decimal;
  listingId: string;
  category: string;
  name: string;
  event: {
    id: string;
    name: string;
    organizerId: string;
    clientId: string;
    startAt: Date;
    endAt: Date;
    commissionPct: Prisma.Decimal | null;
    feePolicyId: string | null;
    /** Null for an event booked before api#858, or not from a package. */
    packageBilling: PackageBilling | null;
  };
}

const EVENT_FIELDS = {
  select: {
    id: true,
    name: true,
    organizerId: true,
    clientId: true,
    startAt: true,
    endAt: true,
    commissionPct: true,
    feePolicyId: true,
    packageBilling: true,
  },
} as const;

const PRICED = {
  agreedPrice: true,
  commissionAmount: true,
  platformFeeAmount: true,
  processingFeeAmount: true,
} as const;

/** A line's full charge; takes stored Decimals or a fresh breakdown's numbers. */
const chargeOf = (r: {
  agreedPrice: Prisma.Decimal.Value;
  commissionAmount: Prisma.Decimal.Value | null;
  platformFeeAmount: Prisma.Decimal.Value | null;
  processingFeeAmount: Prisma.Decimal.Value | null;
}) =>
  new Prisma.Decimal(r.agreedPrice)
    .add(r.commissionAmount ?? 0)
    .add(r.platformFeeAmount ?? 0)
    .add(r.processingFeeAmount ?? 0);

/**
 * Whether the booking's total leaves this added item out: it was turned down
 * or removed before paying. Its replacement is then paid in full, not for the
 * difference.
 */
const leftOut = (row: Pick<LineRow, "periods" | "inTotal">) =>
  row.periods != null && row.inTotal === false;

/** Sentinel used to roll back an availability check that passed. */
class Probe extends Error {}

const pendingError = () =>
  new AppError(
    "A replacement is already waiting for an answer",
    409,
    "PROPOSAL_PENDING",
  );

/** A swap's own fields, which a date change (a reschedule) leaves empty. */
function swapOf<
  T extends {
    kind: string | null;
    itemId: string | null;
    replacesTransactionId: string | null;
  },
>(p: T): T & { kind: string; itemId: string; replacesTransactionId: string } {
  if (!p.kind || !p.itemId || !p.replacesTransactionId) {
    throw new AppError("This proposal is not a replacement", 409);
  }
  return p as T & {
    kind: string;
    itemId: string;
    replacesTransactionId: string;
  };
}

export default class EventEditSvc {
  /** The line being replaced, or 404 when it isn't the host's. */
  private static async line(
    kind: ConflictKind,
    id: string,
    hostId: string,
  ): Promise<LineRow> {
    let row: LineRow | null = null;
    if (kind === "asset") {
      const t = await prisma.eventAssetTransaction.findUnique({
        where: { id },
        select: {
          id: true,
          eventId: true,
          bookingId: true,
          status: true,
          quantity: true,
          periods: true,
          inTotal: true,
          ...PRICED,
          asset: { select: { id: true, category: true, name: true } },
          event: EVENT_FIELDS,
        },
      });
      if (t) {
        row = {
          ...t,
          charge: chargeOf(t),
          listingId: t.asset.id,
          category: t.asset.category,
          name: t.asset.name,
        };
      }
    } else if (kind === "service") {
      const t = await prisma.eventServiceTransaction.findUnique({
        where: { id },
        select: {
          id: true,
          eventId: true,
          bookingId: true,
          status: true,
          periods: true,
          inTotal: true,
          ...PRICED,
          service: { select: { id: true, category: true, name: true } },
          event: EVENT_FIELDS,
        },
      });
      if (t) {
        row = {
          ...t,
          quantity: 1,
          charge: chargeOf(t),
          listingId: t.service.id,
          category: t.service.category,
          name: t.service.name,
        };
      }
    } else {
      const t = await prisma.eventVenueTransaction.findUnique({
        where: { id },
        select: {
          id: true,
          eventId: true,
          bookingId: true,
          status: true,
          ...PRICED,
          venue: { select: { id: true, category: true, name: true } },
          event: EVENT_FIELDS,
        },
      });
      if (t) {
        row = {
          ...t,
          quantity: 1,
          periods: null,
          inTotal: null,
          charge: chargeOf(t),
          listingId: t.venue.id,
          category: t.venue.category,
          name: t.venue.name,
        };
      }
    }
    if (!row || row.event.organizerId !== hostId) throw notFound("Supplier");
    return row;
  }

  /** The prices a venue's Mayor agreed with this Event Foxer, by venue. */
  private static async partnerVenuePrices(hostId: string, venueIds: string[]) {
    if (venueIds.length === 0) return new Map<string, Prisma.Decimal>();
    const rows = await prisma.venueEventFoxerAffiliation.findMany({
      where: {
        eventFoxerId: hostId,
        venueId: { in: venueIds },
        status: "approved",
        permissions: { has: "template:attach" },
      },
      select: { venueId: true, agreedPrice: true },
    });
    return new Map(
      rows.map((r) => [r.venueId, r.agreedPrice ?? new Prisma.Decimal(-1)]),
    );
  }

  /**
   * Same-category listings of the same kind that are free for the event's
   * dates. The current listing is left out. Partners first, then by price.
   */
  static async replacements(
    hostId: string,
    kind: ConflictKind,
    transactionId: string,
    /** Km around the event's venue; null = no limit (the wider search). */
    radiusKm: number | null = DEFAULT_REPLACEMENT_RADIUS_KM,
  ): Promise<{
    candidates: ReplacementCandidate[];
    radiusKm: number | null;
    /**
     * How many free listings were left out for being beyond the radius, of
     * the `OUTSIDE_CHECKED` cheapest.
     */
    outsideRadius: number;
  }> {
    const row = await this.line(kind, transactionId, hostId);
    const venue = await this.eventLocation(row, hostId);
    const near: ReplacementCandidate[] = [];
    const far: ReplacementCandidate[] = [];
    for (const c of await this.listingsLike(kind, row, hostId)) {
      const { lat, lng, ...rest } = c;
      const km =
        venue && lat != null && lng != null
          ? distanceKm(venue, { lat, lng })
          : null;
      const out =
        !c.partner && km !== null && radiusKm !== null && km > radiusKm;
      (out ? far : near).push({
        ...rest,
        distanceKm: km === null ? null : Math.round(km * 10) / 10,
      });
    }
    // Partners first; then the nearer ones, those with no saved location
    // last (api#653), each group cheapest first.
    near.sort((x, y) => {
      if (x.partner !== y.partner) return x.partner ? -1 : 1;
      const xn = x.distanceKm == null;
      const yn = y.distanceKm == null;
      if (xn !== yn) return xn ? 1 : -1;
      if (!xn && x.distanceKm !== y.distanceKm) {
        return x.distanceKm! - y.distanceKm!;
      }
      return x.price.comparedTo(y.price);
    });
    // Dates are checked in the order shown, so a full page of taken or far
    // listings never hides a free one further down (api#921).
    const candidates = await this.firstFree(kind, near, row, SHOWN);
    const outside = await this.firstFree(
      kind,
      far.slice(0, OUTSIDE_CHECKED),
      row,
    );
    return { candidates, radiusKm, outsideRadius: outside.length };
  }

  /** The first `take` of `list` that are free on the event's dates, in order. */
  private static async firstFree(
    kind: ConflictKind,
    list: readonly ReplacementCandidate[],
    row: LineRow,
    take = Infinity,
  ): Promise<ReplacementCandidate[]> {
    const free: ReplacementCandidate[] = [];
    for (
      let i = 0;
      i < list.length && free.length < take;
      i += CHECKED_AT_ONCE
    ) {
      const some = list.slice(i, i + CHECKED_AT_ONCE);
      const ok = await Promise.all(
        some.map((c) => this.isFree(kind, c.itemId, row)),
      );
      free.push(...some.filter((_, n) => ok[n]));
    }
    return free.slice(0, take);
  }

  /**
   * Where the event is held: its Place, else a venue it books. A private
   * Place's only while `hostId` may see its address: a few exact distances
   * are enough to work it out (api#840).
   */
  private static async eventLocation(
    row: LineRow,
    hostId: string,
  ): Promise<{ lat: number; lng: number } | null> {
    const event = await prisma.event.findUnique({
      where: { id: row.eventId },
      select: {
        placeId: true,
        venueTransactions: {
          where: { status: { notIn: ["cancelled", "rejected"] } },
          select: { venue: { select: { lat: true, lng: true } } },
        },
      },
    });
    if (event?.placeId) {
      const shown = await PlaceAccessSvc.placesOf({ userId: hostId }, [
        row.eventId,
      ]);
      const place = shown.get(row.eventId);
      return place && "lat" in place
        ? { lat: place.lat, lng: place.lng }
        : null;
    }
    for (const t of event?.venueTransactions ?? []) {
      if (t.venue.lat != null && t.venue.lng != null) {
        return { lat: t.venue.lat, lng: t.venue.lng };
      }
    }
    return null;
  }

  /**
   * A candidate's price for the line. A package's own item keeps its price as
   * listed; an item added to the booking (it stores periods) is priced by the
   * candidate's own rate over the event's time (api#911).
   */
  private static ownRate(
    row: LineRow,
    billingRate: BillingRate,
    price: Prisma.Decimal,
  ): Pick<ReplacementCandidate, "price" | "billing"> {
    // A package's own item is paid by its rate too since api#858; before, it
    // kept its price as listed.
    if (row.periods == null && !row.event.packageBilling) return { price };
    const periods = calculateBillingPeriods(
      row.event.startAt,
      row.event.endAt,
      billingRate,
    );
    return {
      price: price.mul(periods),
      // Only an added item stores them: it is how the two are told apart.
      ...(row.periods != null && { billing: { billingRate, periods } }),
    };
  }

  /**
   * Same-category listings that could replace `row`, partners first, then by
   * what each would cost for this event (api#914). All of them: the order a
   * host sees also depends on who is a partner and how far each one is, so a
   * cut by price here would drop some that belong at the top (api#921).
   * With `itemId`, just that listing, if it qualifies: propose and accept
   * find any listing the host was shown, not only the cheapest few.
   */
  private static async listingsLike(
    kind: ConflictKind,
    row: LineRow,
    hostId: string,
    itemId?: string,
  ): Promise<ReplacementCandidate[]> {
    const id = itemId
      ? { not: row.listingId, equals: itemId }
      : { not: row.listingId };
    if (kind === "asset") {
      const rows = await prisma.asset.findMany({
        where: {
          category: row.category,
          status: "available",
          deletedAt: null,
          id,
        },
        orderBy: [{ price: "asc" }, { id: "asc" }],
        select: {
          id: true,
          name: true,
          category: true,
          price: true,
          billingRate: true,
          lat: true,
          lng: true,
          owner: { select: { name: true } },
        },
      });
      const matched = await this.acceptedMatches(
        hostId,
        "asset",
        rows.map((r) => r.id),
      );
      return rows
        .map((r) => ({
          itemId: r.id,
          name: r.name,
          supplierName: r.owner.name,
          category: r.category,
          ...this.ownRate(
            row,
            r.billingRate,
            // Flat-rate gear is one price whatever the quantity (api#859).
            r.price.mul(billedQuantity(r.billingRate, row.quantity || 1)),
          ),
          partner: matched.has(r.id),
          lat: r.lat,
          lng: r.lng,
        }))
        .sort(partnersFirst);
    }
    if (kind === "service") {
      const rows = await prisma.service.findMany({
        where: {
          category: row.category as Prisma.EnumServiceCategoryFilter["equals"],
          status: "available",
          deletedAt: null,
          id,
        },
        orderBy: [{ price: "asc" }, { id: "asc" }],
        select: {
          id: true,
          name: true,
          category: true,
          price: true,
          billingRate: true,
          lat: true,
          lng: true,
          owner: { select: { name: true } },
        },
      });
      const matched = await this.acceptedMatches(
        hostId,
        "service",
        rows.map((r) => r.id),
      );
      return rows
        .map((r) => ({
          itemId: r.id,
          name: r.name,
          supplierName: r.owner.name,
          category: r.category,
          ...this.ownRate(row, r.billingRate, r.price),
          partner: matched.has(r.id),
          lat: r.lat,
          lng: r.lng,
        }))
        .sort(partnersFirst);
    }
    const rows = await prisma.venue.findMany({
      where: {
        category: row.category,
        status: "available",
        id,
      },
      orderBy: [{ price: "asc" }, { id: "asc" }],
      select: {
        id: true,
        name: true,
        category: true,
        price: true,
        billingRate: true,
        lat: true,
        lng: true,
        mayor: { select: { name: true } },
      },
    });
    const venueIds = rows.map((r) => r.id);
    const [agreed, matched] = await Promise.all([
      this.partnerVenuePrices(hostId, venueIds),
      this.acceptedMatches(hostId, "venue", venueIds),
    ]);
    return rows
      .map((r) => {
        const deal = agreed.get(r.id);
        return {
          itemId: r.id,
          name: r.name,
          supplierName: r.mayor.name,
          category: r.category,
          // The Mayor's agreed price for this Event Foxer replaces the
          // listing price, as it does when a template is priced.
          ...this.ownRate(
            row,
            r.billingRate,
            deal && deal.gte(0) ? deal : r.price,
          ),
          partner: deal !== undefined || matched.has(r.id),
          lat: r.lat,
          lng: r.lng,
        };
      })
      .sort(partnersFirst);
  }

  /**
   * Listings whose Supplier accepted this Event Foxer's match on one of their
   * templates. Those Suppliers already agreed to work with the host, so they
   * count as partners. Shared with adding a line to a package (api#459).
   */
  private static acceptedMatches(
    hostId: string,
    kind: ConflictKind,
    itemIds: string[],
  ): Promise<Set<string>> {
    return acceptedMatchListings(hostId, kind, itemIds);
  }

  /** Whether a listing could be reserved for the event, without reserving it. */
  private static async isFree(
    kind: ConflictKind,
    itemId: string,
    row: LineRow,
  ): Promise<boolean> {
    try {
      await prisma.$transaction(async (tx) => {
        await AvailabilitySvc.reserve(tx, [
          {
            kind,
            itemId,
            dateRange: { start: row.event.startAt, end: row.event.endAt },
            eventId: kind === "service" ? row.eventId : undefined,
            quantity: kind === "asset" ? row.quantity || 1 : undefined,
          },
        ]);
        throw new Probe();
      });
    } catch (err) {
      if (err instanceof Probe) return true;
      if (err instanceof AvailabilityConflictError) return false;
      throw err;
    }
    return true;
  }

  /**
   * Moves what the Event and booking store for a package's lines (Suppliers,
   * the Event Foxer's commission, fees) from the old line to its replacement.
   * The commission of an event paid in one payment is paid out from there, so
   * left as it was the Event Foxer would keep a share the new Supplier is now
   * paid (api#858). An added item is in these totals too, unless it was added
   * before that was recorded.
   */
  private static async moveStoredShares(
    tx: Prisma.TransactionClient,
    kind: ConflictKind,
    row: LineRow,
    bookingId: string,
    snapshot: Awaited<ReturnType<typeof this.priceReplacement>>["snapshot"],
  ) {
    if (row.periods != null && row.inTotal == null) return;
    if (!("commissionAmount" in snapshot)) return;
    const args = {
      where: { id: row.id },
      select: {
        agreedPrice: true,
        commissionAmount: true,
        platformFeeAmount: true,
        processingFeeAmount: true,
      },
    } as const;
    const stored =
      kind === "asset"
        ? await tx.eventAssetTransaction.findUniqueOrThrow(args)
        : kind === "service"
          ? await tx.eventServiceTransaction.findUniqueOrThrow(args)
          : await tx.eventVenueTransaction.findUniqueOrThrow(args);
    // Priced before lines stored their parts: nothing to move.
    if (stored.commissionAmount == null) return;
    const zero = new Prisma.Decimal(0);
    const old = leftOut(row)
      ? {
          agreedPrice: zero,
          commissionAmount: zero,
          platformFeeAmount: zero,
          processingFeeAmount: zero,
        }
      : stored;
    const change = (now: Prisma.Decimal.Value, was: Prisma.Decimal | null) => ({
      increment: new Prisma.Decimal(now).sub(was ?? 0),
    });
    const commission = change(snapshot.commissionAmount, old.commissionAmount);
    const platformFee = change(
      snapshot.platformFeeAmount,
      old.platformFeeAmount,
    );
    const processingFee = change(
      snapshot.processingFeeAmount,
      old.processingFeeAmount,
    );
    await tx.event.update({
      where: { id: row.eventId },
      data: {
        itemsTotal: change(snapshot.agreedPrice, old.agreedPrice),
        hostMarkupAmount: commission,
        platformFeeAmount: platformFee,
        processingFeeAmount: processingFee,
      },
    });
    await tx.booking.update({
      where: { id: bookingId },
      data: { hostMarkup: commission, platformFee, processingFee },
    });
  }

  /** Under the booking's lock: the item is in or out of the total as read. */
  private static async stillCounted(
    tx: Prisma.TransactionClient,
    kind: ConflictKind,
    row: LineRow,
  ) {
    const args = { where: { id: row.id }, select: { inTotal: true } } as const;
    const now =
      kind === "asset"
        ? await tx.eventAssetTransaction.findUniqueOrThrow(args)
        : await tx.eventServiceTransaction.findUniqueOrThrow(args);
    if (now.inTotal !== row.inTotal) {
      throw new AppError(
        "This item changed since the replacement was proposed. Ask your host to propose it again.",
        409,
        "PROPOSAL_PRICE_CHANGED",
      );
    }
  }

  /** The replacement's price and how it is charged, from the server's rates. */
  private static async priceReplacement(
    kind: ConflictKind,
    row: LineRow,
    candidate: ReplacementCandidate,
  ) {
    if (row.event.commissionPct == null) {
      // An item added to a venue booked on its own carries its own fee.
      if (candidate.billing && kind !== "venue") {
        const snapshot = {
          agreedPrice: candidate.price,
          ...candidate.billing,
          ...(await PricingSvc.itemOnDirectBooking(
            kind,
            candidate.category,
            candidate.price,
            row.event.feePolicyId,
          )),
        };
        return {
          snapshot,
          charge: candidate.price.add(snapshot.platformFeeAmount),
        };
      }
      // An Event booked before per-line pricing: checkout prices the line.
      return {
        snapshot: { agreedPrice: candidate.price, ...candidate.billing },
        charge: candidate.price,
      };
    }
    // `candidate.price` is already the whole line (per unit × quantity, or
    // once for flat-rate gear), so it is priced as one line.
    const priced = (commissionPct: number) =>
      PricingSvc.calculateEventBreakdownForLines(
        [
          {
            kind,
            listingId: candidate.itemId,
            category: candidate.category,
            unitPrice: candidate.price,
          },
        ],
        commissionPct,
        { bookedUnder: row.event.feePolicyId },
      );
    if (row.event.packageBilling === "per_event" && row.periods == null) {
      // The event was sold for one price, which never moves: the replacement
      // takes this item's share of it, and the Event Foxer bears the
      // difference (api#858).
      try {
        const held = settlePackagePrice(row.charge, await priced(0));
        return { snapshot: lineSnapshot(held.lines[0]), charge: row.charge };
      } catch (e) {
        if (!(e instanceof PackagePriceTooLowError)) throw e;
        throw new PackagePriceTooLowError(
          e.sellingPrice,
          e.cost,
          e.remedy,
          "This listing costs more than its share of the package price, and the customer's price can't go up. Pick one that costs less.",
        );
      }
    }
    const breakdown = await priced(commissionPctOf(row.event.commissionPct));
    const snapshot = {
      ...lineSnapshot(breakdown.lines[0]),
      // An added item's replacement keeps its rate and periods (api#911).
      ...candidate.billing,
    };
    return { snapshot, charge: chargeOf(snapshot) };
  }

  /**
   * The Event Foxer proposes a replacement for a line that needs one. The
   * citizen is told, and the proposal is posted to the event's chat with them.
   */
  static async propose(
    hostId: string,
    input: {
      kind: ConflictKind;
      transactionId: string;
      itemId: string;
      note?: string;
    },
    now: Date = new Date(),
  ) {
    const row = await this.line(input.kind, input.transactionId, hostId);

    const detail = await EventConflictSvc.eventDetail(hostId, row.eventId);
    const shown = detail.suppliers.find(
      (s) => s.transactionId === row.id && s.kind === input.kind,
    );
    if (!shown?.reason) {
      throw new AppError("This Supplier doesn't need replacing", 409);
    }
    if (shown.pendingProposalId) throw pendingError();
    if (!row.bookingId) throw new AppError("This event has no booking", 409);
    const booking = await prisma.booking.findUnique({
      where: { id: row.bookingId },
      select: { id: true, userId: true, status: true },
    });
    if (!booking || booking.status === "cancelled") {
      throw new AppError("This booking is cancelled", 409);
    }
    if (!EDITABLE.includes(booking.status)) {
      throw new BookingNotEditableError();
    }
    // A date change waiting for an answer moves every line, so a swap waits.
    const reschedule = await prisma.eventEditProposal.count({
      where: {
        bookingId: booking.id,
        type: "reschedule",
        status: "pending",
        expiresAt: { gte: now },
      },
    });
    if (reschedule > 0) {
      throw new AppError(
        "A date change is waiting for the citizen's answer. Withdraw it first.",
        409,
        "PROPOSAL_PENDING",
      );
    }

    const [candidate] = await this.listingsLike(
      input.kind,
      row,
      hostId,
      input.itemId,
    );
    if (!candidate) {
      throw new AppError(
        "Pick a listing of the same kind and category that is available",
        400,
      );
    }
    if (!(await this.isFree(input.kind, candidate.itemId, row))) {
      throw new AppError(
        "That listing is not free on the event's dates",
        409,
        "AVAILABILITY_CONFLICT",
      );
    }

    const { charge } = await this.priceReplacement(input.kind, row, candidate);
    const current = leftOut(row) ? new Prisma.Decimal(0) : row.charge;
    let proposal;
    try {
      proposal = await prisma.eventEditProposal.create({
        data: {
          eventId: row.eventId,
          bookingId: booking.id,
          proposedById: hostId,
          kind: input.kind,
          replacesTransactionId: row.id,
          itemId: candidate.itemId,
          quantity: input.kind === "asset" ? row.quantity || 1 : 1,
          currentPrice: current,
          proposedPrice: charge,
          priceDelta: charge.sub(current),
          note: input.note?.trim() || null,
          expiresAt: new Date(now.getTime() + PROPOSAL_HOURS * 3_600_000),
        },
      });
    } catch (err) {
      // The partial unique index: another proposal for this line got there first.
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === "P2002"
      ) {
        throw pendingError();
      }
      throw err;
    }

    await this.tellCitizen(booking.userId, row, candidate, proposal).catch(
      (e) => console.error(`Proposal ${proposal.id} was not announced`, e),
    );
    return proposal;
  }

  private static async tellCitizen(
    citizenId: string,
    row: LineRow,
    candidate: ReplacementCandidate,
    proposal: { id: string; bookingId: string; proposedPrice: Prisma.Decimal },
  ) {
    const text = `${row.name} can't be part of ${row.event.name}. The host proposes ${candidate.name} instead. Open your booking to accept or decline.`;
    await NotificationSvc.create({
      userId: citizenId,
      type: "EVENT_EDIT_PROPOSED",
      title: "Your host proposes a replacement",
      message: text,
      metadata: {
        link: bookingLink(proposal.bookingId),
        bookingId: proposal.bookingId,
        proposalId: proposal.id,
      },
    });
    // The event's chat with the citizen (the Shared Inbox, ADR 0005), so the
    // two can talk it over. The answer itself is given on the proposal.
    const { default: ConversationService } =
      await import("../conversations/conversation.service");
    const thread = (await ConversationService.startInboxConversation(
      row.event.organizerId,
      { eventId: row.eventId, guestId: citizenId },
    )) as { id: string };
    await ConversationService.sendMessage({
      conversationId: thread.id,
      senderId: row.event.organizerId,
      content: text,
    });
  }

  /**
   * A booking's proposals, for its citizen or its host; newest first. Date
   * changes are left out unless asked for, so an app that only knows swaps
   * doesn't show one as an empty swap.
   */
  static async forBooking(
    userId: string,
    bookingId: string,
    now: Date = new Date(),
    includeReschedule = false,
  ) {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: { userId: true, event: { select: { organizerId: true } } },
    });
    if (
      !booking ||
      (booking.userId !== userId && booking.event?.organizerId !== userId)
    ) {
      throw notFound("Booking");
    }
    await this.expireOld(bookingId, now);
    const rows = await prisma.eventEditProposal.findMany({
      where: includeReschedule ? { bookingId } : { bookingId, type: "swap" },
      orderBy: { createdAt: "desc" },
    });
    return Promise.all(rows.map((p) => this.describe(p)));
  }

  /** Lazily expires a booking's overdue proposals, as edit requests do (0003). */
  private static async expireOld(bookingId: string, now: Date) {
    const overdue = await prisma.eventEditProposal.findMany({
      where: { bookingId, status: "pending", expiresAt: { lt: now } },
      select: { id: true, deltaPaymentIntentId: true },
    });
    for (const p of overdue) await this.expire(p.id, p.deltaPaymentIntentId);
  }

  /** A proposal with the names of the old and new listings. */
  private static async describe(p: {
    id: string;
    type?: string;
    kind: string | null;
    itemId: string | null;
    replacesTransactionId: string | null;
    [k: string]: unknown;
  }) {
    if (p.type === "reschedule" || !p.kind || !p.itemId) {
      const { deltaPaymentIntentId: _pi, deltaRefundId: _r, ...rest } = p;
      return {
        ...rest,
        awaitingPayment: false,
        itemName: "",
        replacesName: "",
      };
    }
    const swap = swapOf(p);
    const name = async (kind: string, listingId: string) => {
      if (kind === "asset") {
        return (
          await prisma.asset.findUnique({
            where: { id: listingId },
            select: { name: true },
          })
        )?.name;
      }
      if (kind === "service") {
        return (
          await prisma.service.findUnique({
            where: { id: listingId },
            select: { name: true },
          })
        )?.name;
      }
      return (
        await prisma.venue.findUnique({
          where: { id: listingId },
          select: { name: true },
        })
      )?.name;
    };
    const replacedListing =
      swap.kind === "asset"
        ? (
            await prisma.eventAssetTransaction.findUnique({
              where: { id: swap.replacesTransactionId },
              select: { assetId: true },
            })
          )?.assetId
        : swap.kind === "service"
          ? (
              await prisma.eventServiceTransaction.findUnique({
                where: { id: swap.replacesTransactionId },
                select: { serviceId: true },
              })
            )?.serviceId
          : (
              await prisma.eventVenueTransaction.findUnique({
                where: { id: swap.replacesTransactionId },
                select: { venueId: true },
              })
            )?.venueId;
    const { deltaPaymentIntentId, deltaRefundId: _refund, ...rest } = p;
    return {
      ...rest,
      // Accepted on a paid booking, with the difference still to pay.
      awaitingPayment: rest.status === "pending" && !!deltaPaymentIntentId,
      itemName: (await name(swap.kind, swap.itemId)) ?? "",
      replacesName: replacedListing
        ? ((await name(swap.kind, replacedListing)) ?? "")
        : "",
    };
  }

  /** A proposal for its citizen, with what accepting it needs. */
  private static async load(citizenId: string, proposalId: string) {
    const p = await prisma.eventEditProposal.findUnique({
      where: { id: proposalId },
      include: {
        booking: { select: { userId: true, status: true } },
        event: { select: { name: true, organizerId: true } },
      },
    });
    if (!p || p.booking.userId !== citizenId) throw notFound("Proposal");
    return p;
  }

  /** The citizen's answer, after the checks both answers share. */
  private static async openFor(
    citizenId: string,
    proposalId: string,
    now: Date,
  ) {
    const p = await this.load(citizenId, proposalId);
    if (p.status === "pending" && p.expiresAt < now) {
      await this.expire(p.id, p.deltaPaymentIntentId);
      throw new AppError("This proposal has expired", 409);
    }
    if (p.status !== "pending") {
      throw new AppError(`This proposal was already ${p.status}`, 409);
    }
    return p;
  }

  /**
   * Ends a proposal no one answered in time. A payment begun for it is
   * cancelled so it can't go through later; one that already went through is
   * applied or refunded by settlePayment (the app, the webhook or the sweep).
   */
  private static async expire(id: string, paymentIntentId: string | null) {
    await prisma.eventEditProposal.updateMany({
      where: { id, status: "pending" },
      data: { status: "expired" },
    });
    if (paymentIntentId) await this.cancelIntent(paymentIntentId);
  }

  private static async cancelIntent(paymentIntentId: string) {
    try {
      await stripe().paymentIntents.cancel(paymentIntentId);
    } catch {
      // Already succeeded or cancelled. A paid one is settled by Stripe's
      // webhook or the sweep (settleUnsettledPaid): refunded in full (api#873).
    }
  }

  /** The line, the listing and its price, re-checked as the citizen answers. */
  private static async prepare(proposal: {
    id: string;
    kind: string | null;
    replacesTransactionId: string | null;
    proposedById: string;
    itemId: string | null;
    proposedPrice: Prisma.Decimal;
    currentPrice: Prisma.Decimal;
  }) {
    const p = swapOf(proposal);
    const kind = p.kind as ConflictKind;
    const row = await this.line(kind, p.replacesTransactionId, p.proposedById);
    const [candidate] = p.itemId
      ? await this.listingsLike(kind, row, p.proposedById, p.itemId)
      : [];
    if (!candidate) {
      throw new AppError("That listing is no longer available", 409);
    }
    const priceMoved = () =>
      new AppError(
        "The price changed since this was proposed. Ask your host to propose it again.",
        409,
        "PROPOSAL_PRICE_CHANGED",
      );
    const { snapshot, charge } = await this.priceReplacement(
      kind,
      row,
      candidate,
    ).catch((e) => {
      // It fitted the package's price when proposed (api#858). The reason is
      // the host's business, not the citizen's.
      throw e instanceof PackagePriceTooLowError ? priceMoved() : e;
    });
    // The citizen agreed to the price they were shown. If the listing's price
    // has moved since, this proposal ends and the host proposes it again.
    if (!charge.equals(p.proposedPrice)) throw priceMoved();
    // Turned down or removed since: the difference they agreed to is no longer
    // what the replacement adds.
    if (leftOut(row) && !p.currentPrice.isZero()) throw priceMoved();
    return { kind, row, candidate, snapshot };
  }

  /**
   * The citizen accepts. On an unpaid booking, or a paid one whose total goes
   * down or stays the same, the swap applies now: the new line is added
   * awaiting its Supplier and the old one is let go (a paid booking gets the
   * difference back). A paid booking whose total goes up pays the difference
   * first: this returns what the app needs to take that payment, and
   * confirmPayment applies the swap once it has gone through.
   */
  static async accept(
    citizenId: string,
    proposalId: string,
    now: Date = new Date(),
  ) {
    const p = await this.openFor(citizenId, proposalId, now);
    if (!EDITABLE.includes(p.booking.status)) {
      throw new BookingNotEditableError();
    }
    // A date change keeps every agreed price, so there is nothing to pay.
    if (p.type === "reschedule") return EventRescheduleSvc.accept(p, now);
    const paid = p.booking.status !== "pending";
    let prepared;
    try {
      prepared = await this.prepare(p);
    } catch (err) {
      if (err instanceof AppError && err.code === "PROPOSAL_PRICE_CHANGED") {
        await this.expire(p.id, p.deltaPaymentIntentId);
      }
      throw err;
    }
    const delta = p.priceDelta;

    if (paid && delta.gt(0)) return this.startPayment(citizenId, p, delta);

    // A lower price on a paid booking: what is owed back is queued in the
    // same transaction as the change, and sent once it has committed (api#873).
    const { refunds, ...applied } = await this.apply(p, prepared, delta, now, {
      giveBack: paid && delta.lt(0),
    });
    await this.sendDecrease(p.id, refunds);
    return applied;
  }

  /**
   * The PaymentIntent for the difference, created once per proposal: accepting
   * again (the app was closed mid-payment) resumes the same one. Only the one
   * stored on the proposal is ever handed out, since that is the one settled.
   */
  private static async startPayment(
    citizenId: string,
    p: { id: string; deltaPaymentIntentId: string | null },
    delta: Prisma.Decimal,
  ) {
    const amount = toStripeCents(delta.toNumber());
    // The citizen's Stripe customer: they can save the card or pay with a
    // saved one (api#879).
    const customer = await SavedCardsSvc.customerFor(citizenId);
    if (p.deltaPaymentIntentId) {
      const pi = await SavedCardsSvc.withCustomer(
        await stripe().paymentIntents.retrieve(p.deltaPaymentIntentId),
        customer,
      );
      if (pi.status !== "canceled") {
        return {
          proposalId: p.id,
          paymentRequired: true as const,
          amount: delta,
          clientSecret: pi.client_secret,
          paid: pi.status === "succeeded",
        };
      }
    }
    const pi = await stripe().paymentIntents.create({
      amount,
      currency: "php",
      // Not `bookingId`: the payment webhook acts on that, and this is not a
      // booking's own payment. confirmPayment records it once applied.
      metadata: { eventEditProposalId: p.id },
      description: "Event change — price difference",
      automatic_payment_methods: { enabled: true },
      ...(customer ? { customer } : {}),
    });
    const stored = await prisma.eventEditProposal.updateMany({
      where: {
        id: p.id,
        status: "pending",
        deltaPaymentIntentId: p.deltaPaymentIntentId,
      },
      data: { deltaPaymentIntentId: pi.id },
    });
    if (stored.count === 1) {
      return {
        proposalId: p.id,
        paymentRequired: true as const,
        amount: delta,
        clientSecret: pi.client_secret,
        paid: false,
      };
    }
    // Accepted twice at once, or ended meanwhile: this payment is not the
    // proposal's, so it is cancelled and never given to the app.
    await this.cancelIntent(pi.id);
    const now = await prisma.eventEditProposal.findUniqueOrThrow({
      where: { id: p.id },
      select: { status: true, deltaPaymentIntentId: true },
    });
    if (now.status !== "pending" || !now.deltaPaymentIntentId) {
      throw new AppError(`This proposal was already ${now.status}`, 409);
    }
    const current = await stripe().paymentIntents.retrieve(
      now.deltaPaymentIntentId,
    );
    return {
      proposalId: p.id,
      paymentRequired: true as const,
      amount: delta,
      clientSecret: current.client_secret,
      paid: current.status === "succeeded",
    };
  }

  /**
   * After the citizen paid the difference: the app's confirm call. Settled by
   * the same code as Stripe's webhook and the sweep (api#873).
   */
  static async confirmPayment(
    citizenId: string,
    proposalId: string,
    now: Date = new Date(),
  ) {
    const p = await this.load(citizenId, proposalId);
    return this.settlePayment(p.id, now);
  }

  /**
   * The difference was paid: applies the swap and records the payment, once,
   * whoever gets here first (the app's confirm call, Stripe's webhook, or the
   * sweep of ended proposals). If the swap can no longer apply (the listing
   * was taken, the price moved, the host withdrew it), the payment is refunded
   * in full through the refund queue instead (api#873).
   */
  static async settlePayment(proposalId: string, now: Date = new Date()) {
    const p = await prisma.eventEditProposal.findUnique({
      where: { id: proposalId },
      include: {
        booking: { select: { userId: true, status: true } },
        event: { select: { name: true, organizerId: true } },
      },
    });
    if (!p) throw notFound("Proposal");
    if (p.status === "accepted" && p.appliedTransactionId) {
      return { proposalId: p.id, transactionId: p.appliedTransactionId };
    }
    if (p.type === "reschedule") {
      if (p.status === "accepted") return { proposalId: p.id };
      throw new AppError("There is nothing to pay for this proposal", 409);
    }
    if (!p.deltaPaymentIntentId) {
      throw new AppError("There is nothing to pay for this proposal", 409);
    }
    const pi = await stripe().paymentIntents.retrieve(p.deltaPaymentIntentId);
    if (pi.status !== "succeeded") {
      throw new AppError(
        "The payment hasn't gone through yet",
        409,
        "PAYMENT_NOT_COMPLETE",
      );
    }
    const delta = p.priceDelta;
    if (pi.amount !== toStripeCents(delta.toNumber())) {
      // Never kept: what was taken is given back, whatever it was.
      await this.refundUnapplied(
        p,
        pi.id,
        new Prisma.Decimal(pi.amount).div(100),
      );
      throw new AppError(
        "The payment doesn't match this change. It was refunded.",
        409,
        "PAYMENT_MISMATCH",
      );
    }

    // Paid in time even if the proposal lapsed while the card was charged.
    const answerable =
      (p.status === "pending" || p.status === "expired") &&
      EDITABLE.includes(p.booking.status);
    try {
      if (!answerable) {
        throw new AppError(`This proposal was already ${p.status}`, 409);
      }
      const prepared = await this.prepare(p);
      const applied = await this.apply(p, prepared, delta, now, {
        claimFrom: ["pending", "expired"],
        paidBy: pi.id,
      });
      return {
        proposalId: applied.proposalId,
        transactionId: applied.transactionId,
      };
    } catch (err) {
      // Another caller applied it meanwhile: the same answer, nothing to undo.
      const again = await prisma.eventEditProposal.findUnique({
        where: { id: p.id },
        select: { status: true, appliedTransactionId: true },
      });
      if (again?.status === "accepted" && again.appliedTransactionId) {
        return { proposalId: p.id, transactionId: again.appliedTransactionId };
      }
      if (!(err instanceof AppError)) throw err;
      await this.refundUnapplied(p, pi.id, delta);
      throw new AppError(
        `${err.message} Your payment of the difference was refunded.`,
        409,
        err.code ?? "CHANGE_NOT_APPLIED",
      );
    }
  }

  /** One settling of a proposal's payment at a time: applied or given back. */
  private static async lockSettling(tx: AppTransactionClient, id: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`event-change-settle:${id}`}))`;
  }

  /**
   * Gives back a difference that was paid for a change that didn't apply:
   * queued once under the settle lock (never for a change another caller has
   * just applied), then sent; the refund sweep sends it again if Stripe
   * doesn't answer.
   */
  private static async refundUnapplied(
    p: { id: string; bookingId: string },
    intent: string,
    amount: Prisma.Decimal,
  ) {
    const refund = await prisma.$transaction(async (tx) => {
      await this.lockSettling(tx, p.id);
      const now = await tx.eventEditProposal.findUnique({
        where: { id: p.id },
        select: { appliedTransactionId: true },
      });
      if (now?.appliedTransactionId) return null;
      await tx.eventEditProposal.updateMany({
        where: { id: p.id, status: { in: ["pending", "expired"] } },
        data: { status: "expired" },
      });
      const done = await tx.refund.findFirst({
        where: { providerIntent: intent },
      });
      return (
        done ??
        (await queueRefund(tx, {
          target: { bookingId: p.bookingId },
          intent,
          amount,
          currency: "PHP",
          reason: "Event change not applied — difference refunded",
          sendKey: `event-edit-undo-${p.id}`,
        }))
      );
    });
    if (refund) await sendRefunds([refund]);
  }

  /**
   * What a paid booking gets back when its total goes down: from its paid
   * payments, newest first, never more than is left on each, or on the line.
   * Worked out and queued in the change's transaction (api#873), once the
   * booking, the line and the payments are held, so a refund made at the same
   * moment is counted here or counts this one (api#935).
   */
  private static async queueDecrease(
    tx: AppTransactionClient,
    p: { id: string; bookingId: string; eventId: string },
    replaced: { kind: ConflictKind; id: string },
    amount: Prisma.Decimal,
  ): Promise<Refund[]> {
    if (replaced.kind === "asset") {
      await tx.$executeRaw`SELECT id FROM event_asset_transactions WHERE id = ${replaced.id} FOR UPDATE`;
    } else if (replaced.kind === "service") {
      await tx.$executeRaw`SELECT id FROM event_service_transactions WHERE id = ${replaced.id} FOR UPDATE`;
    } else {
      await tx.$executeRaw`SELECT id FROM event_venue_transactions WHERE id = ${replaced.id} FOR UPDATE`;
    }
    const payments = (
      await PaymentRepo.getBookingPayments(p.bookingId, undefined, tx)
    )
      .filter(
        (x) =>
          // One partly refunded by an earlier change still holds the rest.
          RefundSvc.isRefundable(x) && x.providerReference?.startsWith("pi_"),
      )
      .sort((a, b) => (b.paidAt?.getTime() ?? 0) - (a.paidAt?.getTime() ?? 0));
    await PaymentRepo.lockPayments(
      payments.map((x) => x.id),
      tx,
    );
    const refunded = await RefundSvc.refundedByPayment(
      payments.map((x) => x.id),
      tx,
    );
    // An admin may have given the replaced line back already.
    const room = await lineRoom(p.eventId, replaced.id, tx);
    let left = room ? Prisma.Decimal.min(amount, room) : amount;
    const owed: Refund[] = [];
    for (const payment of payments) {
      if (left.lte(0)) break;
      const held = payment.amount.sub(
        refunded.get(payment.id) ?? new Prisma.Decimal(0),
      );
      if (held.lte(0)) continue;
      const part = Prisma.Decimal.min(held, left);
      owed.push(
        await queueRefund(tx, {
          target: { bookingId: p.bookingId },
          paymentId: payment.id,
          intent: payment.providerReference!,
          amount: part,
          currency: "PHP",
          reason: "Event change — price decreased",
          sendKey: `${swapRefundKey(p.id)}${payment.id}`,
        }),
      );
      left = left.sub(part);
    }
    if (left.gt(0)) {
      console.error(
        `[PAYMENT-ATTENTION] Proposal ${p.id}: ${left.toString()} of the difference had no payment left to refund`,
      );
    }
    return owed;
  }

  /** Sends the decrease refunds once the change has committed. */
  private static async sendDecrease(proposalId: string, refunds: Refund[]) {
    if (refunds.length === 0) return;
    const sent = await sendRefunds(refunds);
    const first = sent.find((r) => r.providerReference)?.providerReference;
    if (first) {
      await prisma.eventEditProposal
        .update({ where: { id: proposalId }, data: { deltaRefundId: first } })
        .catch((e) =>
          console.error(`Proposal ${proposalId}: refund id not stored`, e),
        );
    }
  }

  /**
   * Paid proposals that ended without being applied or given back: the app
   * closed after paying and the webhook didn't get through, or a payment
   * went through as the proposal was withdrawn. Run by the refund sweep;
   * each is settled like the app's confirm call (applied if it still can be,
   * refunded otherwise). Returns how many were looked at.
   */
  static async settleUnsettledPaid(now: Date = new Date()): Promise<number> {
    const quiet = new Date(now.getTime() - 10 * 60_000);
    const since = new Date(now.getTime() - 30 * 86_400_000);
    // A row with nothing left to do is marked and drops out, and the rest are
    // read page by page, so old rows can never hide newer ones (api#873).
    const done = (id: string) =>
      prisma.eventEditProposal
        .update({ where: { id }, data: { settleCheckedAt: now } })
        .catch((e) => console.error(`Proposal ${id}: not marked checked`, e));
    let looked = 0;
    let after: string | undefined;
    for (let page = 0; page < SETTLE_SWEEP_PAGES; page++) {
      const rows = await prisma.eventEditProposal.findMany({
        where: {
          type: { not: "reschedule" },
          deltaPaymentIntentId: { not: null },
          appliedTransactionId: null,
          settleCheckedAt: null,
          status: { in: ["pending", "expired", "declined", "withdrawn"] },
          updatedAt: { lte: quiet, gte: since },
          // After the last page, not a cursor: a row marked on its page
          // no longer matches, and a cursor on it would skip the next one.
          ...(after && { id: { gt: after } }),
        },
        orderBy: { id: "asc" },

        take: SETTLE_SWEEP_PAGE_SIZE,
        select: { id: true, deltaPaymentIntentId: true },
      });
      if (rows.length === 0) break;
      after = rows[rows.length - 1].id;
      looked += rows.length;
      for (const row of rows) {
        const given = await prisma.refund.findFirst({
          where: { providerIntent: row.deltaPaymentIntentId },
          select: { id: true },
        });
        if (given) {
          await done(row.id);
          continue;
        }
        try {
          const pi = await stripe().paymentIntents.retrieve(
            row.deltaPaymentIntentId!,
          );
          // Cancelled: never charged, nothing to give back.
          if (pi.status === "canceled") await done(row.id);
          if (pi.status !== "succeeded") continue;
          await this.settlePayment(row.id, now);
        } catch (e) {
          if (e instanceof AppError) continue; // refunded, or nothing to do
          console.error(`Proposal ${row.id} couldn't be settled`, e);
        }
      }
      if (rows.length < SETTLE_SWEEP_PAGE_SIZE) break;
    }
    return looked;
  }

  /**
   * Applies an accepted proposal: the new line awaiting its Supplier, the old
   * one let go, and the booking's and event's totals moved by the difference.
   */
  private static async apply(
    p: {
      id: string;
      bookingId: string;
      eventId: string;
      quantity: number;
      event: { name: string; organizerId: string };
    },
    prepared: Awaited<ReturnType<typeof EventEditSvc.prepare>>,
    delta: Prisma.Decimal,
    now: Date,
    opts: {
      claimFrom?: ("pending" | "expired")[];
      /** The difference was paid on this intent: recorded with the change. */
      paidBy?: string;
      /** The booking was paid and its price goes down: the rest goes back. */
      giveBack?: boolean;
    } = {},
  ) {
    const { claimFrom = ["pending"], paidBy, giveBack = false } = opts;
    const { kind, row, candidate, snapshot } = prepared;
    // A partner already agreed to work with this Event Foxer, so their line
    // is booked now. Anyone else confirms within CONFIRM_HOURS.
    const partner = candidate.partner;
    const base = {
      eventId: row.eventId,
      bookingId: p.bookingId,
      ...snapshot,
      ...(partner
        ? { status: "approved" as const, confirmationDeadline: null }
        : {
            status: "pending_provider_confirmation" as const,
            confirmationDeadline: new Date(
              now.getTime() + CONFIRM_HOURS * 3_600_000,
            ),
          }),
      included: true,
    };

    let created: { id: string; providerId: string; refunds: Refund[] };
    try {
      created = await prisma.$transaction(async (tx) => {
        if (paidBy) {
          // Its payment was given back already: a repeated event from Stripe
          // must not make the change for free (api#873).
          await this.lockSettling(tx, p.id);
          const undone = await tx.refund.findFirst({
            where: { providerIntent: paidBy },
            select: { id: true },
          });
          if (undone) throw new AppError("This change was not made.", 409);
        }
        // The booking may have been cancelled since it was read: checked
        // under its row lock, so a change never lands on a cancelled booking.
        await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${p.bookingId} FOR UPDATE`;
        const current = await tx.booking.findUnique({
          where: { id: p.bookingId },
          select: { status: true },
        });
        if (!current || !EDITABLE.includes(current.status)) {
          throw new AppError(
            "This booking can no longer be changed.",
            409,
            "BOOKING_NOT_EDITABLE",
          );
        }
        // Taken first, so two answers to the same proposal apply once.
        const claimed = await tx.eventEditProposal.updateMany({
          where: { id: p.id, status: { in: claimFrom } },
          data: { status: "accepted", respondedAt: now },
        });
        if (claimed.count !== 1) {
          throw new AppError("This proposal was already answered", 409);
        }
        await AvailabilitySvc.reserve(tx, [
          {
            kind,
            itemId: candidate.itemId,
            dateRange: { start: row.event.startAt, end: row.event.endAt },
            eventId: kind === "service" ? row.eventId : undefined,
            quantity: kind === "asset" ? p.quantity : undefined,
          },
        ]);

        let line: { id: string; providerId: string };
        const counted =
          row.inTotal == null
            ? {}
            : await this.stillCounted(tx, kind, row).then(() => ({
                inTotal: true,
              }));
        if (kind === "asset") {
          const asset = await tx.asset.findUniqueOrThrow({
            where: { id: candidate.itemId },
            select: { ownerId: true, currency: true },
          });
          line = await tx.eventAssetTransaction.create({
            data: {
              ...base,
              ...counted,
              assetId: candidate.itemId,
              providerId: asset.ownerId,
              quantity: p.quantity,
              currency: asset.currency,
            },
            select: { id: true, providerId: true },
          });
          if (LIVE.includes(row.status)) {
            await tx.eventAssetTransaction.update({
              where: { id: row.id },
              data: { status: "cancelled" },
            });
          }
        } else if (kind === "service") {
          const service = await tx.service.findUniqueOrThrow({
            where: { id: candidate.itemId },
            select: { ownerId: true, currency: true },
          });
          line = await tx.eventServiceTransaction.create({
            data: {
              ...base,
              ...counted,
              serviceId: candidate.itemId,
              providerId: service.ownerId,
              currency: service.currency,
            },
            select: { id: true, providerId: true },
          });
          if (LIVE.includes(row.status)) {
            await tx.eventServiceTransaction.update({
              where: { id: row.id },
              data: { status: "cancelled" },
            });
          }
        } else {
          const venue = await tx.venue.findUniqueOrThrow({
            where: { id: candidate.itemId },
            select: { mayorId: true },
          });
          line = await tx.eventVenueTransaction.create({
            data: {
              ...base,
              venueId: candidate.itemId,
              providerId: venue.mayorId,
            },
            select: { id: true, providerId: true },
          });
          if (LIVE.includes(row.status)) {
            await tx.eventVenueTransaction.update({
              where: { id: row.id },
              data: { status: "cancelled" },
            });
          }
        }
        await tx.eventEditProposal.update({
          where: { id: p.id },
          data: { appliedTransactionId: line.id },
        });
        await this.moveStoredShares(tx, kind, row, p.bookingId, snapshot);
        // What the booking comes to now: checkout and the app's pay button
        // read it, and a later refund is worked out against it.
        if (!delta.isZero()) {
          await tx.booking.update({
            where: { id: p.bookingId },
            data: { totalAmount: { increment: delta } },
          });
          await tx.event.update({
            where: { id: row.eventId },
            data: { totalAmount: { increment: delta } },
          });
        }
        // api#710: the customer accepted this line under its current policy.
        await stampEventLinePolicies(row.eventId, tx);
        // The change and its money move together (api#873).
        if (paidBy) {
          await PaymentRepo.createPayment(
            {
              bookingId: p.bookingId,
              amount: delta.toNumber(),
              currency: "PHP",
              method: "stripe",
              paymentType: "full",
              paymentStatus: PaymentStatus.paid,
              transactionId: paidBy,
              paidAt: now,
            },
            tx,
          );
        }
        const refunds = giveBack
          ? await this.queueDecrease(tx, p, { kind, id: row.id }, delta.abs())
          : [];
        return { ...line, refunds };
      });
    } catch (err) {
      if (err instanceof AvailabilityConflictError) {
        throw new AppError(
          "That listing is no longer free on the event's dates",
          409,
          "AVAILABILITY_CONFLICT",
        );
      }
      throw err;
    }

    await Promise.all([
      NotificationSvc.create({
        userId: p.event.organizerId,
        type: "EVENT_EDIT_ACCEPTED",
        title: "Replacement accepted",
        message: partner
          ? `The citizen accepted ${candidate.name} for ${p.event.name}. ${candidate.supplierName} is your partner, so it's booked.`
          : `The citizen accepted ${candidate.name} for ${p.event.name}. It is waiting for its Supplier to confirm.`,
        metadata: { link: eventLink(p.eventId), proposalId: p.id },
      }),
      partner
        ? NotificationSvc.create({
            userId: created.providerId,
            type: "EVENT_EDIT_BOOKED",
            title: "You're booked",
            message: `${p.event.name} picked ${candidate.name} as a replacement. You're partners, so there's nothing to confirm.`,
            metadata: {
              transactionId: created.id,
              kind,
              link: providerRequestsLink(),
            },
          })
        : NotificationSvc.create({
            userId: created.providerId,
            type: "EVENT_EDIT_REQUEST",
            title: "A new event request",
            message: `${p.event.name} would like ${candidate.name}. Confirm or decline within ${CONFIRM_HOURS} hours.`,
            metadata: {
              transactionId: created.id,
              kind,
              link: providerRequestsLink(),
            },
          }),
    ]).catch((e) => console.error(`Proposal ${p.id} answer not announced`, e));

    return {
      proposalId: p.id,
      transactionId: created.id,
      refunds: created.refunds,
    };
  }

  /** The citizen declines; the line still needs replacing. */
  static async decline(
    citizenId: string,
    proposalId: string,
    now: Date = new Date(),
  ) {
    const p = await this.openFor(citizenId, proposalId, now);
    const claimed = await prisma.eventEditProposal.updateMany({
      where: { id: p.id, status: "pending" },
      data: { status: "declined", respondedAt: now },
    });
    if (claimed.count !== 1) {
      throw new AppError("This proposal was already answered", 409);
    }
    if (p.deltaPaymentIntentId) await this.cancelIntent(p.deltaPaymentIntentId);
    await NotificationSvc.create({
      userId: p.event.organizerId,
      type: "EVENT_EDIT_DECLINED",
      title:
        p.type === "reschedule"
          ? "Date change declined"
          : "Replacement declined",
      message:
        p.type === "reschedule"
          ? `The citizen declined moving ${p.event.name} to another date. It stays on its current date.`
          : `The citizen declined your replacement for ${p.event.name}. You can propose another.`,
      metadata: {
        link: eventLink(p.eventId),
        proposalId: p.id,
        proposalType: p.type,
      },
    }).catch((e) => console.error(`Proposal ${p.id} decline not announced`, e));
    return { proposalId: p.id, status: "declined" as const };
  }

  /** The host takes back a proposal the citizen hasn't answered. */
  static async withdraw(hostId: string, proposalId: string) {
    const p = await prisma.eventEditProposal.findUnique({
      where: { id: proposalId },
      select: { id: true, proposedById: true, deltaPaymentIntentId: true },
    });
    if (!p || p.proposedById !== hostId) throw notFound("Proposal");
    const claimed = await prisma.eventEditProposal.updateMany({
      where: { id: p.id, status: "pending" },
      data: { status: "withdrawn", respondedAt: new Date() },
    });
    if (claimed.count !== 1) {
      throw new AppError(
        "Only a proposal waiting for an answer can be withdrawn",
        409,
      );
    }
    // A difference the citizen is paying right now can't go through; one
    // already paid is refunded when the app confirms it.
    if (p.deltaPaymentIntentId) await this.cancelIntent(p.deltaPaymentIntentId);
    return { proposalId: p.id, status: "withdrawn" as const };
  }
}
