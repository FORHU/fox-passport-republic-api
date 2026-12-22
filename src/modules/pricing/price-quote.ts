import { Prisma } from "@prisma/client";
import { AppError } from "../../utils/errors";
import { calculateBillingPeriods } from "../../utils/pricing";

/**
 * The price of one booking before it is made, as every price preview answers
 * (api#850). A preview prices with the same function as the booking it stands
 * for, so the two can't differ. Nothing is stored: a quote holds no price, and
 * the booking prices again (`assertQuotedTotal`).
 *
 * `subtotalAmount - discountAmount + platformFeeAmount = totalAmount`, to the
 * cent, so an app shows these lines and never works one out.
 */
export interface PriceQuote {
  /** What the Foxers charge: `unitPrice × periods × quantity`, plus a venue's extra guests. */
  itemsTotal: number;
  /** The price above the fee line. For a package it includes the Event Foxer's commission and the processing fee. */
  subtotalAmount: number;
  discountAmount: number;
  voucherId: string | null;
  voucherCode: string | null;
  platformFeeAmount: number;
  totalAmount: number;
  currency: string;
  /** The listing's own unit; a package is priced per day. */
  billingRate: string;
  unitPrice: number;
  /** How many `billingRate` units the dates cover. */
  periods: number;
  quantity: number;
  startAt: string;
  endAt: string;
}

type Amount = Prisma.Decimal | number;

/** To the cent, half-up, as the booking's `Decimal(12, 2)` columns store it. */
const toCents = (amount: Amount) =>
  new Prisma.Decimal(amount).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

export function buildPriceQuote(input: {
  pricing: {
    itemsTotal: Amount;
    discountAmount: Amount;
    voucherId: string | null;
    voucherCode: string | null;
    platformFeeAmount: Amount;
    totalAmount: Amount;
  };
  currency: string;
  billingRate: string;
  unitPrice: Amount;
  periods: number;
  quantity?: number;
  startAt: Date;
  endAt: Date;
}): PriceQuote {
  const { pricing } = input;
  const total = toCents(pricing.totalAmount);
  const fee = toCents(pricing.platformFeeAmount);
  const discount = toCents(pricing.discountAmount);
  return {
    itemsTotal: toCents(pricing.itemsTotal).toNumber(),
    // From the total, so the lines add up whatever each one rounded to.
    subtotalAmount: total.minus(fee).plus(discount).toNumber(),
    discountAmount: discount.toNumber(),
    voucherId: pricing.voucherId,
    voucherCode: pricing.voucherCode,
    platformFeeAmount: fee.toNumber(),
    totalAmount: total.toNumber(),
    currency: input.currency.toUpperCase(),
    billingRate: input.billingRate,
    unitPrice: toCents(input.unitPrice).toNumber(),
    periods: input.periods,
    quantity: input.quantity ?? 1,
    startAt: input.startAt.toISOString(),
    endAt: input.endAt.toISOString(),
  };
}

/** The quote for one gear or service booking. */
export function itemPriceQuote(
  listing: {
    price: Prisma.Decimal;
    billingRate: Parameters<typeof calculateBillingPeriods>[2];
    currency: string;
  },
  pricing: Parameters<typeof buildPriceQuote>[0]["pricing"],
  startAt: Date,
  endAt: Date,
  quantity = 1,
): PriceQuote {
  return buildPriceQuote({
    pricing,
    currency: listing.currency,
    billingRate: listing.billingRate,
    unitPrice: listing.price,
    periods: calculateBillingPeriods(startAt, endAt, listing.billingRate),
    quantity,
    startAt,
    endAt,
  });
}

export const PRICE_CHANGED = "PRICE_CHANGED";

/**
 * Refuses a booking whose price is no longer the one the person saw, before
 * anything is created, and answers with today's quote. An app that sends no
 * `quotedTotal` books at today's price, as before.
 */
export function assertQuotedTotal(
  quotedTotal: number | undefined,
  quote: () => PriceQuote,
): void {
  if (quotedTotal === undefined) return;
  const now = quote();
  if (toCents(quotedTotal).equals(now.totalAmount)) return;
  throw new AppError(
    "The price has changed since you saw it. Check the new price, then book.",
    409,
    PRICE_CHANGED,
    { quote: now },
  );
}
