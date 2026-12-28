import { Prisma } from "@prisma/client";
import { AppError } from "../../utils/errors";
import type { EventBreakdown } from "./event-breakdown";

/**
 * How a package's selling price meets what its Suppliers are owed (api#858,
 * owner decision 2026-12-28).
 *
 * - The customer pays the package's price: its per-day price for each day, or
 *   the one price its Event Foxer set for the whole event.
 * - Each Supplier is paid by their own rate over the time they are reserved,
 *   whatever the package sells for.
 * - What is left after the Suppliers and the fees is the Event Foxer's. When
 *   nothing covers them, the package can't be booked until it is repriced:
 *   a Supplier is never paid less, and the customer never charged more.
 */

const Decimal = Prisma.Decimal;

export const PACKAGE_REPRICE_REQUIRED = "PACKAGE_REPRICE_REQUIRED";

/**
 * The price doesn't cover the Suppliers and fees. `sellingPrice` and `cost`
 * are for the Event Foxer only, so they are not in the error's details, which
 * are sent to whoever asked.
 */
export class PackagePriceTooLowError extends AppError {
  constructor(
    readonly sellingPrice: Prisma.Decimal,
    readonly cost: Prisma.Decimal,
    /** What its Event Foxer can do about it, for them only. */
    readonly remedy = "Raise its price",
    message = "This package can't be booked for these dates at its current price. Try other dates, or message its Event Foxer.",
  ) {
    super(message, 409, PACKAGE_REPRICE_REQUIRED);
  }
}

/** The largest percentage `commissionPct` (Decimal(5, 2)) can store. */
const MAX_STORED_PCT = 999.99;

/**
 * Shares what `sellingPrice` leaves over `costs` (the Suppliers' lines priced
 * with no commission) across those lines as the Event Foxer's commission, in
 * proportion to each Supplier's price. The lines then add up to exactly
 * `sellingPrice`, so checkout, payouts and refunds, which all read the stored
 * lines, need no rule of their own.
 */
export function settlePackagePrice(
  sellingPrice: Prisma.Decimal.Value,
  costs: EventBreakdown,
  remedy?: string,
): EventBreakdown {
  // The price is shared over the Suppliers' lines, so it needs one.
  if (costs.lines.length === 0) {
    throw new AppError(
      "This package has no Suppliers yet, so it can't be booked.",
      409,
      "PACKAGE_WITHOUT_SUPPLIERS",
    );
  }
  const price = new Decimal(sellingPrice).toDecimalPlaces(
    2,
    Decimal.ROUND_HALF_UP,
  );
  const cost = new Decimal(costs.total);
  const margin = price.minus(cost);
  if (margin.isNegative()) {
    throw new PackagePriceTooLowError(price, cost, remedy);
  }

  // Free Suppliers only: nothing to be in proportion to, so share evenly.
  const even = new Decimal(costs.itemsTotal).isZero();
  const whole = even
    ? new Decimal(costs.lines.length)
    : new Decimal(costs.itemsTotal);
  let weight = new Decimal(0);
  let given = new Decimal(0);
  const lines = costs.lines.map((line) => {
    // Rounded on the running total, so the shares add up to the margin.
    weight = weight.plus(even ? 1 : line.price);
    const upTo = margin
      .times(weight)
      .dividedBy(whole)
      .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const commission = upTo.minus(given);
    given = upTo;
    const pct =
      line.price > 0
        ? commission.times(100).dividedBy(line.price).toDecimalPlaces(2)
        : new Decimal(0);
    return {
      ...line,
      commission: commission.toNumber(),
      // What the share comes to, for display; amounts never come from it.
      commissionPct: Decimal.min(pct, MAX_STORED_PCT).toNumber(),
      lineTotal: new Decimal(line.lineTotal).plus(commission).toNumber(),
    };
  });
  return {
    ...costs,
    lines,
    commissionTotal: margin.toNumber(),
    total: price.toNumber(),
    estimatedTotal: price.toNumber(),
  };
}
