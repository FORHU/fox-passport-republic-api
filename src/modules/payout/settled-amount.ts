import { Prisma } from "@prisma/client";
import {
  decimalsOf,
  fromStripeAmount,
  toStripeAmount,
} from "../../utils/currency";

/**
 * Stripe settles a peso payment on our US account in dollars, and then only
 * transfers dollars of it. So a payout is kept in the currency the client paid,
 * and sent as its part of what that payment settled at.
 */
export interface SettledPayout {
  payoutAmount: Prisma.Decimal;
  currency: string;
  /** What was sent for `payoutAmount`. Null: it was sent as it is. */
  settledAmount: Prisma.Decimal | null;
  settledCurrency: string | null;
}

/** Of a payment: what was charged, and what it settled at, in minor units. */
export interface Settlement {
  charged: number;
  settled: number;
  currency: string;
}

/** Rounded down, so the parts of a payment never add up to more than it. */
export function settledPart(
  amount: Prisma.Decimal,
  currency: string,
  of: Settlement,
): Prisma.Decimal {
  const minor = new Prisma.Decimal(toStripeAmount(amount.toNumber(), currency))
    .mul(of.settled)
    .div(of.charged)
    .floor();
  return new Prisma.Decimal(fromStripeAmount(minor.toNumber(), of.currency));
}

/** What to take back of the transfer, in Stripe's units, for [amount] of it. */
export function toTransferUnits(
  amount: Prisma.Decimal,
  payout: SettledPayout,
): number {
  if (!payout.settledAmount || !payout.settledCurrency) {
    return toStripeAmount(amount.toNumber(), payout.currency);
  }
  const sent = toStripeAmount(
    payout.settledAmount.toNumber(),
    payout.settledCurrency,
  );
  // At least one cent: Stripe refuses a reversal of nothing.
  return Math.max(
    1,
    new Prisma.Decimal(sent)
      .mul(amount)
      .div(payout.payoutAmount)
      .floor()
      .toNumber(),
  );
}

/** The other way: Stripe's units of the transfer, in the payout's currency. */
export function fromTransferUnits(
  units: number,
  payout: SettledPayout,
): Prisma.Decimal {
  if (!payout.settledAmount || !payout.settledCurrency) {
    return new Prisma.Decimal(fromStripeAmount(units, payout.currency));
  }
  const sent = toStripeAmount(
    payout.settledAmount.toNumber(),
    payout.settledCurrency,
  );
  return payout.payoutAmount
    .mul(units)
    .div(sent)
    .toDecimalPlaces(decimalsOf(payout.currency));
}
