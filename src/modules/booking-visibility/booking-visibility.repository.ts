import { prisma, AppTransactionClient } from "../../utils/prisma";
import { ON_LIST } from "../booking/attendee.where";
import { notFound } from "../../utils/errors";

const BOOKING_SELECT = {
  userId: true,
  status: true,
  startAt: true,
  guestCount: true,
  publicListing: { select: { name: true, description: true, openSpots: true } },
  // People who left a public event on their own (api#601).
  _count: { select: { attendees: { where: ON_LIST }, publicDepartures: true } },
} as const;

const read = (client: AppTransactionClient, bookingId: string) =>
  client.booking.findUnique({
    where: { id: bookingId },
    select: BOOKING_SELECT,
  });

export type BookingVisibilityRow = NonNullable<
  Awaited<ReturnType<typeof read>>
>;

export interface PublicListingInput {
  name: string;
  description: string;
  openSpots: number;
}

export default class BookingVisibilityRepo {
  static async find(bookingId: string) {
    return read(prisma, bookingId);
  }

  /**
   * Stores the choice; null makes it private. `check` sees the booking under
   * its row lock, the one BookingRepo.addAttendees takes, so guests and open
   * spots can't together go over the booked guests.
   */
  static async save(
    bookingId: string,
    listing: PublicListingInput | null,
    check: (booking: BookingVisibilityRow) => void,
  ): Promise<BookingVisibilityRow> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
      const booking = await read(tx, bookingId);
      if (!booking) throw notFound("Booking");
      check(booking);
      if (listing) {
        await tx.bookingPublicListing.upsert({
          where: { bookingId },
          create: { bookingId, ...listing },
          update: listing,
        });
      } else {
        await tx.bookingPublicListing.deleteMany({ where: { bookingId } });
      }
      return { ...booking, publicListing: listing };
    });
  }

  /**
   * After a booking's guest count went down, in the same transaction: lowers
   * the open spots to what still fits, or makes the event private when nothing
   * does. The booking's row is already locked by that change.
   */
  static async fitToGuests(tx: AppTransactionClient, bookingId: string) {
    const booking = await read(tx, bookingId);
    if (!booking?.publicListing) return;
    const room = booking.guestCount - booking._count.attendees;
    if (booking.publicListing.openSpots <= room) return;
    if (room < 1) {
      await tx.bookingPublicListing.delete({ where: { bookingId } });
    } else {
      await tx.bookingPublicListing.update({
        where: { bookingId },
        data: { openSpots: room },
      });
    }
  }
}
