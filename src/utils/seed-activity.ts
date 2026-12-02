import { Prisma } from "@prisma/client";

/**
 * Seeded activity (api#524): the one rule for what counts as real.
 *
 * Activity is seeded when the booking is a seeded one or its Citizen is a
 * seeded account (`isSeed`). A real Citizen's booking on a seeded event is
 * real: the shared databases are mostly seeded events, and testers book them.
 *
 * Seeded activity never earns Tokens or stamps and never moves milestones,
 * achievements, leaderboards or analytics. It is still shown, so demos work,
 * and never deleted.
 *
 * Filters only; `SeedRepo.isRealActivity` answers it for one user or booking.
 */

/** Accounts that are not seeded. */
export const REAL_USER = {
  isSeed: false,
} as const satisfies Prisma.UserWhereInput;

/** Bookings that are real activity: not seeded, by a Citizen who is not. */
export const REAL_BOOKING = {
  isSeed: false,
  user: REAL_USER,
} as const satisfies Prisma.BookingWhereInput;

/** Stamps from real activity. */
export const REAL_STAMP = {
  booking: REAL_BOOKING,
} as const satisfies Prisma.PassportStampWhereInput;
