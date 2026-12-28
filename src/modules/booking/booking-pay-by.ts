import { prisma } from "../../utils/prisma";

/**
 * When a private package booking has to be paid by, or it is cancelled
 * (api#815). `Booking.expiresAt` is that deadline, but only once every line
 * has been answered: while a Supplier is still deciding it is the wait for
 * them, not a time to pay, so it is not shown as one. A Supplier's answer
 * moves it to 24 hours on (TransactionStatusSvc), and the unpaid-payment
 * sweep cancels the booking when it passes (PaymentRepo.cancelExpiredPayments).
 *
 * A public event keeps its own deadline in `publicListing.payBy`, so it, and
 * one still asking its owner, are left out here.
 *
 * One query for the whole page, run after the booking cache: the answer
 * depends on the clock and on lines that change on their own.
 */
/** Cached bookings hold their dates as ISO strings. */
type Deadlined = {
  id: string;
  status: string;
  expiresAt?: Date | string | null;
};
const toDate = (d: Date | string): Date =>
  d instanceof Date ? d : new Date(d);

export async function payByOf(
  bookings: Deadlined[],
  now: Date = new Date(),
): Promise<Map<string, Date>> {
  const due = bookings.filter(
    (b) => b.status === "pending" && b.expiresAt && toDate(b.expiresAt) > now,
  );
  const result = new Map<string, Date>();
  if (due.length === 0) return result;

  const waiting = {
    some: { included: true, status: "pending_provider_confirmation" as const },
  };
  const notPayable = await prisma.booking.findMany({
    where: {
      id: { in: due.map((b) => b.id) },
      OR: [
        { assetTransactions: waiting },
        { serviceTransactions: waiting },
        { venueTransactions: waiting },
        { publicListing: { isNot: null } },
        {
          publicAgreements: {
            some: { status: { in: ["pending", "countered"] } },
          },
        },
      ],
    },
    select: { id: true },
  });
  const skip = new Set(notPayable.map((b) => b.id));
  for (const b of due) {
    if (!skip.has(b.id) && b.expiresAt) result.set(b.id, toDate(b.expiresAt));
  }
  return result;
}

/** `bookings` with `payBy`: the deadline, or null when there isn't one to show. */
export async function withPayBy<T extends Deadlined>(
  bookings: T[],
): Promise<(T & { payBy: Date | null })[]> {
  const deadlines = await payByOf(bookings);
  return bookings.map((b) => ({ ...b, payBy: deadlines.get(b.id) ?? null }));
}
