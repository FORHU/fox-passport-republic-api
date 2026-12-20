import { Prisma } from "@prisma/client";
import { AppError } from "../../utils/errors";
import { bookingDays } from "../../utils/booking-days";

/** What a venue's price is worked out from. */
export interface VenuePriceInput {
  price: Prisma.Decimal;
  billingRate: string;
  capacity: number;
  extraGuestRate: Prisma.Decimal | null;
}

/**
 * A venue's own price for the dates and guests, before any discount or fee:
 * its flat rate for up to `capacity` guests, times the billing periods the
 * dates cover, plus `extraGuestRate` for each guest beyond capacity (same
 * periods). Guest count never multiplies the base price.
 *
 * One rule for every way a venue is priced: a direct venue booking
 * (`BookingSvc.priceVenueBooking`) and a quotation's venue line (api#526).
 * Refuses an end before the start, more than 60 days, and guests beyond
 * capacity at a venue with no extra-guest rate.
 */
export function venueItemsTotal(
  venue: VenuePriceInput,
  startAt: Date,
  endAt: Date,
  guestCount: number,
): { itemsTotal: Prisma.Decimal; extraGuests: number; periods: number } {
  // Also refuses an end before the start, and over 60 days.
  const days = bookingDays(startAt, endAt);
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

  const extraGuests = Math.max(0, guestCount - venue.capacity);
  if (extraGuests > 0 && !venue.extraGuestRate) {
    throw new AppError(
      `This venue only accommodates ${venue.capacity} guests and does not accept requests beyond capacity.`,
      400,
    );
  }
  const overageAmount = venue.extraGuestRate
    ? venue.extraGuestRate.mul(rateMultiplier).mul(extraGuests)
    : new Prisma.Decimal(0);
  return {
    itemsTotal: venue.price.mul(rateMultiplier).add(overageAmount),
    extraGuests,
    periods: rateMultiplier,
  };
}
