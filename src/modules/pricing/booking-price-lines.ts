import { BillingRate, Prisma } from "@prisma/client";
import { AppError } from "../../utils/errors";
import { bookingDays } from "../../utils/booking-days";
import { billedQuantity, calculateBillingPeriods } from "../../utils/pricing";
import { venuePeriods } from "./venue-price";
import { sessionPeriods } from "../service-booking/service-sessions";

/**
 * What a gear, service or direct venue booking was agreed at, and what a change
 * to it costs (api#851). Pure: no database, no Stripe.
 *
 * The rule: a purchase that was accepted is never priced again. A change keeps
 * what is still booked at the price it was bought for, charges only what is
 * added, at today's price, and gives back only what is taken off, at the price
 * that was paid for it.
 */

type Decimal = Prisma.Decimal;
type Amount = Prisma.Decimal | number;
const D = (n: Amount) => new Prisma.Decimal(n);
const ZERO = D(0);
const DAY = 86_400_000;

/** To the cent, half-up, as the `Decimal(12, 2)` columns store it. */
const cents = (n: Amount) =>
  D(n).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

export type PriceLineItem = "base" | "extra_guest";

/** One purchase row's terms, before it is attached to a booking. */
export interface PriceLineTerms {
  kind: "original" | "addition" | "reduction";
  item: PriceLineItem;
  reversesId?: string | null;
  units: Decimal;
  unitPrice: Decimal;
  billingRate: string;
  includedGuests: number | null;
  itemsAmount: Decimal;
  discountAmount: Decimal;
  feePercent: Decimal;
  fixedFeeAmount: Decimal;
  platformFeeAmount: Decimal;
  totalAmount: Decimal;
  refundPercent?: Decimal | null;
  estimated?: boolean;
}

export interface StoredPriceLine extends PriceLineTerms {
  id: string;
  createdAt: Date;
}

/**
 * The rows for a new booking, from the price it is being made at. The fixed fee
 * sits on the listing's own row. Rounding goes to that row too, so the rows add
 * up to the booking's stored total.
 */
export function originalPriceLines(input: {
  itemsTotal: Amount;
  discountAmount: Amount;
  platformFeeAmount: Amount;
  totalAmount: Amount;
  feePercent: Amount;
  fixedFee: Amount;
  unitPrice: Amount;
  billingRate: string;
  units: number;
  /** Venues only. */
  includedGuests?: number | null;
  extraGuests?: { unitPrice: Amount; units: number } | null;
  estimated?: boolean;
}): PriceLineTerms[] {
  const items = cents(input.itemsTotal);
  const discount = cents(input.discountAmount);
  const total = cents(input.totalAmount);
  const fee = total.minus(items).plus(discount);
  const shared = {
    kind: "original" as const,
    billingRate: input.billingRate,
    includedGuests: input.includedGuests ?? null,
    feePercent: D(input.feePercent),
    estimated: input.estimated ?? false,
  };

  const lines: PriceLineTerms[] = [];
  let left = { items, discount, fee };
  const extra = input.extraGuests;
  if (extra && extra.units > 0 && items.gt(0)) {
    const extraItems = cents(D(extra.unitPrice).mul(extra.units));
    const share = extraItems.div(items);
    const extraDiscount = cents(discount.mul(share));
    const extraFee = cents(fee.minus(input.fixedFee).mul(share));
    lines.push({
      ...shared,
      item: "extra_guest",
      units: D(extra.units),
      unitPrice: cents(extra.unitPrice),
      itemsAmount: extraItems,
      discountAmount: extraDiscount,
      fixedFeeAmount: ZERO,
      platformFeeAmount: extraFee,
      totalAmount: extraItems.minus(extraDiscount).plus(extraFee),
    });
    left = {
      items: items.minus(extraItems),
      discount: discount.minus(extraDiscount),
      fee: fee.minus(extraFee),
    };
  }
  lines.unshift({
    ...shared,
    item: "base",
    units: D(input.units),
    unitPrice: cents(input.unitPrice),
    itemsAmount: left.items,
    discountAmount: left.discount,
    fixedFeeAmount: cents(input.fixedFee),
    platformFeeAmount: left.fee,
    totalAmount: left.items.minus(left.discount).plus(left.fee),
  });
  return lines;
}

/** What is booked: the dates, how many, and for how many people. */
export interface BookedScope {
  startAt: Date;
  endAt: Date;
  quantity: number;
  guestCount: number;
  /**
   * A service booking's sessions (api#910). When given, the time priced is the
   * sessions', each counted on its own as booking counts them, never the gaps.
   */
  sessions?: { startAt: Date; endAt: Date }[];
}

/** The listing as it is offered today: prices additions only. */
export interface CurrentOffer {
  price: Decimal;
  billingRate: string;
  capacity?: number;
  extraGuestRate?: Decimal | null;
}

export interface BookingChangePrice {
  lines: PriceLineTerms[];
  /** What the added part costs. */
  addedTotal: Decimal;
  /** What is given back, after the cancellation policy. */
  refundTotal: Decimal;
  /** addedTotal - refundTotal: charged when positive, refunded when negative. */
  delta: Decimal;
}

/** The time a booking is priced for: whole started days at a venue. */
const spanOf = (kind: "item" | "venue", s: BookedScope) => {
  if (kind === "venue") return bookingDays(s.startAt, s.endAt) * DAY;
  if (s.sessions) {
    return s.sessions.reduce((sum, x) => {
      if (x.endAt.getTime() < x.startAt.getTime()) {
        throw new AppError("The end can't be before the start", 400);
      }
      return sum + x.endAt.getTime() - x.startAt.getTime();
    }, 0);
  }
  if (s.endAt.getTime() < s.startAt.getTime()) {
    throw new AppError("The end can't be before the start", 400);
  }
  return s.endAt.getTime() - s.startAt.getTime();
};

const periodsOf = (kind: "item" | "venue", rate: string, span: number) =>
  kind === "venue"
    ? venuePeriods(rate, span / DAY)
    : calculateBillingPeriods(new Date(0), new Date(span), rate as BillingRate);

/** How many of [rate]'s billing units a booking's dates come to. */
export const billedPeriods = (
  kind: "item" | "venue",
  rate: string,
  scope: BookedScope,
) =>
  kind === "item" && scope.sessions
    ? sessionPeriods(scope.sessions, rate as BillingRate)
    : periodsOf(kind, rate, spanOf(kind, scope));

/** How much of a purchase row is still booked. */
function remainingUnits(line: StoredPriceLine, all: StoredPriceLine[]) {
  return all
    .filter((l) => l.kind === "reduction" && l.reversesId === line.id)
    .reduce((left, l) => left.plus(l.units), line.units);
}

/**
 * Prices a change. Moving the same length of time to other dates adds nothing
 * and takes nothing off, so it is free whatever the listing costs today.
 *
 * What is taken off comes from the latest purchase first. Its refund is that
 * purchase's own price, less its share of the discount, plus its percentage
 * fee, times [refundPercent]. The fixed fee stays: it was charged once for the
 * booking, and the booking goes on.
 */
export function priceBookingChange(input: {
  kind: "item" | "venue";
  lines: StoredPriceLine[];
  current: BookedScope;
  proposed: BookedScope;
  offer: CurrentOffer;
  /** Today's percentage fee, for additions. */
  feePercent: Amount;
  /** What the agreed cancellation policy gives back right now, 0-100. */
  refundPercent: Amount;
  /**
   * api#910: the parts of the booking being taken off, each with what the
   * policy gives back for it, such as a service's removed sessions, each from
   * its own start. The time taken off is shared out by [weight]; without
   * parts, all of it gets [refundPercent].
   */
  refundParts?: { weight: number; refundPercent: Amount }[];
}): BookingChangePrice {
  const { kind, lines, current, proposed, offer } = input;
  const purchases = lines.filter((l) => l.kind !== "reduction");
  const originals = purchases.filter((l) => l.kind === "original");
  if (originals.length === 0) throw new Error("Booking has no price lines");
  const agreedRate = originals[0].billingRate;
  const oneRate = purchases.every((l) => l.billingRate === agreedRate);
  const sameRate = oneRate && offer.billingRate === agreedRate;

  const span = spanOf(kind, current);
  const newSpan = spanOf(kind, proposed);
  const periods = billedPeriods(kind, agreedRate, current);
  const newPeriods = billedPeriods(kind, agreedRate, proposed);
  const keptPeriods = Math.min(periods, newPeriods);
  // Units charged: flat-rate gear is one, whatever the quantity (api#859).
  const bookedUnits = billedQuantity(agreedRate, current.quantity);
  const keptQuantity = Math.min(
    bookedUnits,
    billedQuantity(agreedRate, proposed.quantity),
  );
  const offerUnits = billedQuantity(offer.billingRate, proposed.quantity);
  // What is already covered, counted in today's units: flat-rate gear
  // covered every piece booked, so a listing that changed from flat to
  // daily doesn't charge again for the pieces already held.
  const keptInOfferUnits = billedQuantity(
    offer.billingRate,
    Math.min(current.quantity, proposed.quantity),
  );

  // Added time and units, counted in today's billing unit. When the listing
  // changed its unit since, only the time beyond what is booked is counted.
  // Sessions are counted one by one in today's unit too (api#910).
  const bySessions = kind === "item" && current.sessions && proposed.sessions;
  const offerPeriods = (s: BookedScope) =>
    billedPeriods(kind, offer.billingRate, s);
  const addedPeriods = sameRate
    ? newPeriods - keptPeriods
    : bySessions
      ? Math.max(0, offerPeriods(proposed) - offerPeriods(current))
      : newSpan > span
        ? periodsOf(kind, offer.billingRate, newSpan - span)
        : 0;
  const keptInOffer = sameRate
    ? keptPeriods
    : bySessions
      ? Math.min(offerPeriods(proposed), offerPeriods(current))
      : periodsOf(kind, offer.billingRate, Math.min(span, newSpan));
  const addedBase =
    addedPeriods * offerUnits +
    keptInOffer * Math.max(0, offerUnits - keptInOfferUnits);

  const unitsLeft = (item: PriceLineItem) =>
    purchases
      .filter((l) => l.item === item)
      .reduce((sum, l) => sum.plus(remainingUnits(l, lines)), ZERO);

  // Extra guests. Whoever is already booked is covered on the days already
  // bought, even if an older change let them in without charging.
  let addedExtra = 0;
  let removedExtra = ZERO;
  if (kind === "venue") {
    const capacity = offer.capacity ?? 0;
    const extraUnits = unitsLeft("extra_guest");
    const extraNow = extraUnits.div(periods);
    const covered = Prisma.Decimal.max(
      extraNow.plus(originals[0].includedGuests ?? current.guestCount),
      current.guestCount,
    );
    const newGuests = Math.max(
      0,
      proposed.guestCount - Math.max(covered.ceil().toNumber(), capacity),
    );
    const overToday = Math.max(0, proposed.guestCount - capacity);
    addedExtra = newGuests * keptInOffer + overToday * addedPeriods;
    if (addedExtra > 0 && !offer.extraGuestRate) {
      throw new AppError(
        `This venue only accommodates ${capacity} guests and does not accept requests beyond capacity.`,
        400,
      );
    }
    const keptExtra =
      proposed.guestCount >= current.guestCount
        ? extraNow
        : Prisma.Decimal.max(
            0,
            Prisma.Decimal.min(
              extraNow,
              D(proposed.guestCount).minus(covered.minus(extraNow)),
            ),
          );
    removedExtra = Prisma.Decimal.max(
      0,
      extraUnits.minus(keptExtra.mul(keptPeriods)),
    ).toDecimalPlaces(4);
  }

  const removedBase = periods * bookedUnits - keptPeriods * keptQuantity;
  if (!oneRate && (removedBase > 0 || removedExtra.gt(0))) {
    throw new AppError(
      "This booking was bought under two different billing units, so it can't be made smaller here. Contact support to change it.",
      409,
      "BOOKING_CHANGE_UNSUPPORTED",
    );
  }

  const out: PriceLineTerms[] = [];
  const feePercent = D(input.feePercent);
  const add = (item: PriceLineItem, units: number, unitPrice: Decimal) => {
    if (units <= 0) return;
    const itemsAmount = cents(unitPrice.mul(units));
    const platformFeeAmount = cents(itemsAmount.mul(feePercent).div(100));
    out.push({
      kind: "addition",
      item,
      units: D(units),
      unitPrice: cents(unitPrice),
      billingRate: offer.billingRate,
      includedGuests: kind === "venue" ? (offer.capacity ?? null) : null,
      itemsAmount,
      discountAmount: ZERO,
      feePercent,
      fixedFeeAmount: ZERO,
      platformFeeAmount,
      totalAmount: itemsAmount.plus(platformFeeAmount),
    });
  };
  add("base", addedBase, offer.price);
  add("extra_guest", addedExtra, offer.extraGuestRate ?? ZERO);

  // Still booked of a purchase, after what this change already gives back.
  const leftNow = (line: StoredPriceLine) =>
    out
      .filter((l) => l.kind === "reduction" && l.reversesId === line.id)
      .reduce((left, l) => left.plus(l.units), remainingUnits(line, lines));
  const giveBack = (
    item: PriceLineItem,
    removed: Decimal,
    percent = D(input.refundPercent),
  ) => {
    let need = removed;
    const newestFirst = purchases
      .filter((l) => l.item === item)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    for (const line of newestFirst) {
      if (need.lte(0)) break;
      const units = Prisma.Decimal.min(need, leftNow(line));
      if (units.lte(0)) continue;
      need = need.minus(units);
      const part = units.div(line.units).mul(percent).div(100);
      const itemsAmount = cents(line.itemsAmount.mul(part)).neg();
      const discountAmount = cents(line.discountAmount.mul(part)).neg();
      const platformFeeAmount = cents(
        line.platformFeeAmount.minus(line.fixedFeeAmount).mul(part),
      ).neg();
      out.push({
        kind: "reduction",
        item,
        reversesId: line.id,
        units: units.neg(),
        unitPrice: line.unitPrice,
        billingRate: line.billingRate,
        includedGuests: line.includedGuests,
        itemsAmount,
        discountAmount,
        feePercent: line.feePercent,
        fixedFeeAmount: ZERO,
        platformFeeAmount,
        totalAmount: itemsAmount.minus(discountAmount).plus(platformFeeAmount),
        refundPercent: percent,
        estimated: line.estimated,
      });
    }
  };
  const parts = (input.refundParts ?? []).filter((p) => p.weight > 0);
  const weights = parts.reduce((sum, p) => sum + p.weight, 0);
  if (parts.length > 0 && removedBase > 0) {
    // Shared out by weight, to 4 places; the last part takes what is left.
    let left = D(removedBase);
    parts.forEach((p, i) => {
      const units =
        i === parts.length - 1
          ? left
          : D(removedBase).mul(p.weight).div(weights).toDecimalPlaces(4);
      left = left.minus(units);
      giveBack("base", units, D(p.refundPercent));
    });
  } else {
    giveBack("base", D(removedBase));
  }
  giveBack("extra_guest", removedExtra);

  const sum = (kindOf: PriceLineTerms["kind"]) =>
    out
      .filter((l) => l.kind === kindOf)
      .reduce((total, l) => total.plus(l.totalAmount), ZERO);
  const addedTotal = sum("addition");
  const refundTotal = sum("reduction").neg();
  return {
    lines: out,
    addedTotal,
    refundTotal,
    delta: addedTotal.minus(refundTotal),
  };
}

type BalanceLine = Pick<
  StoredPriceLine,
  "id" | "kind" | "units" | "fixedFeeAmount" | "totalAmount"
> & { reversesId?: string | null };

/**
 * What became of each purchase: how much of it is still booked, what was given
 * back for the rest, and what the cancellation policy kept of that.
 */
export function purchaseBalances(lines: BalanceLine[]) {
  return lines
    .filter((l) => l.kind !== "reduction")
    .map((bought) => {
      const reductions = lines.filter(
        (l) => l.kind === "reduction" && l.reversesId === bought.id,
      );
      const price = bought.totalAmount.minus(bought.fixedFeeAmount);
      let unitsLeft = bought.units;
      let refunded = ZERO;
      let kept = ZERO;
      for (const r of reductions) {
        unitsLeft = unitsLeft.plus(r.units);
        refunded = refunded.minus(r.totalAmount);
        kept = kept
          .plus(price.mul(r.units.neg().div(bought.units)))
          .plus(r.totalAmount);
      }
      return { lineId: bought.id, unitsLeft, refunded, kept };
    });
}

/**
 * The share of a booking's price that is still booked: 1 unless a change took
 * something off under a policy that kept part of its price. What was kept then
 * was already settled by the policy, so a later cancellation gives back a
 * percentage of the rest only. Otherwise shrinking a booking before cancelling
 * it would refund more than cancelling it outright.
 */
export function stillBookedShare(lines: BalanceLine[]): Decimal {
  const total = lines.reduce((sum, l) => sum.plus(l.totalAmount), ZERO);
  if (total.lte(0)) return D(1);
  const kept = purchaseBalances(lines).reduce(
    (sum, p) => sum.plus(p.kept),
    ZERO,
  );
  return Prisma.Decimal.max(0, total.minus(kept)).div(total);
}

/** How a change moves a booking's stored amounts. */
export function amountsOf(lines: PriceLineTerms[]) {
  const sum = (
    key: "itemsAmount" | "discountAmount" | "platformFeeAmount" | "totalAmount",
  ) => lines.reduce((total, l) => total.plus(l[key]), ZERO);
  return {
    items: sum("itemsAmount"),
    discount: sum("discountAmount"),
    platformFee: sum("platformFeeAmount"),
    total: sum("totalAmount"),
  };
}
