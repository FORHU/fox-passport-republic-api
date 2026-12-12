/**
 * A package's booking windows (api#675): Citizens with a verified identity
 * book from `priorityOpenAt`, everyone from `publicOpenAt`. With neither set
 * the package books as it always has. Replaces the retired `early_bird` perk
 * check: no perk, XP or level grants early booking, and early booking never
 * changes how a booking is paid.
 *
 * Pure, so the rules are tested without a database.
 */

/** A booking refused because its window isn't open yet for this person. */
export const BOOKING_NOT_OPEN = "BOOKING_NOT_OPEN";
/** A package saved with dates that don't make a valid window. */
export const BOOKING_WINDOW_INVALID = "BOOKING_WINDOW_INVALID";

export interface BookingWindow {
  priorityOpenAt?: Date | string | null;
  publicOpenAt?: Date | string | null;
}

export type BookingWindowDecision =
  | { open: true }
  | {
      open: false;
      /** When this person can book. */
      opensAt: Date;
      /** The priority window is open now, but only to verified Citizens. */
      verifiedOnlyNow: boolean;
    };

const toDate = (v: Date | string | null | undefined): Date | null =>
  v == null ? null : new Date(v);

/**
 * Whether deciding needs to know if the person's identity is verified: only
 * while the priority window is the one that matters. Lets the caller skip
 * the lookup for every package without windows.
 */
export function windowNeedsIdentity(
  window: BookingWindow,
  now: Date = new Date(),
): boolean {
  const publicAt = toDate(window.publicOpenAt);
  const priorityAt = toDate(window.priorityOpenAt);
  return Boolean(publicAt && now < publicAt && priorityAt);
}

export function bookingWindowDecision(
  window: BookingWindow,
  identityVerified: boolean,
  now: Date = new Date(),
): BookingWindowDecision {
  const publicAt = toDate(window.publicOpenAt);
  // No public opening date: open to everyone, as before api#675.
  if (!publicAt || now >= publicAt) return { open: true };

  const priorityAt = toDate(window.priorityOpenAt);
  if (priorityAt && identityVerified) {
    if (now >= priorityAt) return { open: true };
    return { open: false, opensAt: priorityAt, verifiedOnlyNow: false };
  }
  return {
    open: false,
    opensAt: publicAt,
    verifiedOnlyNow: Boolean(priorityAt && now >= priorityAt),
  };
}

/**
 * Why a window can't be saved, or null when it can. `window` is what the
 * package will hold after the save (the request's values over the stored
 * ones), so clearing one date can't leave an incomplete pair behind.
 */
export function bookingWindowProblem(window: BookingWindow): string | null {
  const priorityAt = toDate(window.priorityOpenAt);
  const publicAt = toDate(window.publicOpenAt);
  if (!priorityAt) return null;
  if (!publicAt) {
    return "A priority opening date needs a public opening date too.";
  }
  if (publicAt <= priorityAt) {
    return "The public opening date must be after the priority opening date.";
  }
  return null;
}

/** The refusal message for a closed window. */
export function bookingNotOpenMessage(
  decision: Extract<BookingWindowDecision, { open: false }>,
): string {
  // In UTC, as the dates are stored and returned (owner, 2026-12-11).
  const when = `${decision.opensAt.toLocaleString("en-US", {
    timeZone: "UTC",
    dateStyle: "medium",
    timeStyle: "short",
  })} UTC`;
  return decision.verifiedOnlyNow
    ? `Bookings are open to Citizens with a verified ID now, and to everyone from ${when}.`
    : `Bookings for you open on ${when}.`;
}
