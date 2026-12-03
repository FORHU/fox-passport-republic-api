import { BookingStatus, EventStatus, Prisma } from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { notFound } from "../../utils/errors";

/** Paid bookings whose event is still to come (as PlaceLocationRepo reads it). */
export const LISTED_STATUSES: BookingStatus[] = [
  BookingStatus.confirmed,
  BookingStatus.active,
];

const VENUE = { select: { name: true, city: true, address: true } } as const;

/** What a public event shows, and what the join rules read. */
const LISTING_SELECT = {
  id: true,
  userId: true,
  status: true,
  startAt: true,
  endAt: true,
  isGuestListLocked: true,
  user: { select: { name: true } },
  publicListing: {
    select: { name: true, description: true, openSpots: true },
  },
  event: {
    select: {
      eventStatus: true,
      place: { select: { name: true, city: true, addressLine: true } },
      // The event's own venue, when the booking carries no venue line.
      venueTransactions: {
        where: { status: "approved", included: true },
        orderBy: { createdAt: "asc" },
        take: 1,
        select: { venue: VENUE },
      },
    },
  },
  venueTransactions: {
    where: { included: true },
    orderBy: { createdAt: "asc" },
    take: 1,
    select: { venue: VENUE },
  },
} satisfies Prisma.BookingSelect;

export type PublicEventRow = Prisma.BookingGetPayload<{
  select: typeof LISTING_SELECT;
}>;

/**
 * Listed: public, paid, not started, event not cancelled, and the guest list
 * still open (a list the citizen closed takes nobody new, api#594).
 */
const listedWhere = (now: Date): Prisma.BookingWhereInput => ({
  status: { in: LISTED_STATUSES },
  startAt: { gt: now },
  isGuestListLocked: false,
  event: { eventStatus: { not: EventStatus.cancelled } },
});

export type JoinCheckRow = PublicEventRow & {
  attendees: { userId: string | null; email: string | null }[];
};

export default class PublicEventRepo {
  /** Public events with a spot left, soonest first. */
  static async list(now: Date, skip: number, take: number) {
    const where: Prisma.BookingWhereInput = {
      ...listedWhere(now),
      publicListing: { openSpots: { gt: 0 } },
    };
    const [rows, total] = await prisma.$transaction([
      prisma.booking.findMany({
        where,
        orderBy: [{ startAt: "asc" }, { id: "asc" }],
        skip,
        take,
        select: LISTING_SELECT,
      }),
      prisma.booking.count({ where }),
    ]);
    return { rows, total };
  }

  /** One public booking, full or not; null when it isn't public. */
  static async find(bookingId: string) {
    return prisma.booking.findFirst({
      where: { id: bookingId, publicListing: { isNot: null } },
      select: LISTING_SELECT,
    });
  }

  /** This citizen's place on the booking, if they joined from the list. */
  static async findJoined(bookingId: string, userId: string) {
    return prisma.bookingAttendee.findFirst({
      where: { bookingId, userId, joinedAt: { not: null } },
      select: { ticketCode: true },
    });
  }

  static async findUser(userId: string) {
    return prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true },
    });
  }

  /**
   * Adds the citizen to the guest list and takes one open spot, together.
   * `check` sees the booking under its row lock, the one
   * BookingRepo.addAttendees takes, so two people can't both take the last
   * spot and the guest list plus open spots never pass the booked guests.
   */
  static async join(
    bookingId: string,
    attendee: Omit<Prisma.BookingAttendeeUncheckedCreateInput, "bookingId">,
    check: (booking: JoinCheckRow) => void,
  ) {
    return prisma.$transaction(async (tx) => {
      const booking = await this.lock(tx, bookingId);
      check(booking);
      const joined = await tx.bookingAttendee.create({
        data: { ...attendee, bookingId },
        select: { ticketCode: true },
      });
      await tx.bookingPublicListing.update({
        where: { bookingId },
        data: { openSpots: { decrement: 1 } },
      });
      return joined;
    });
  }

  /**
   * Takes the citizen off the list and gives the spot back, if the event is
   * still public. `check` sees the booking under the same row lock.
   */
  static async leave(
    bookingId: string,
    userId: string,
    check: (booking: JoinCheckRow, joined: boolean) => void,
  ) {
    return prisma.$transaction(async (tx) => {
      const booking = await this.lock(tx, bookingId);
      const joined = await tx.bookingAttendee.findFirst({
        where: { bookingId, userId, joinedAt: { not: null } },
        select: { id: true },
      });
      check(booking, joined !== null);
      await tx.bookingAttendee.delete({ where: { id: joined!.id } });
      if (booking.publicListing) {
        await tx.bookingPublicListing.update({
          where: { bookingId },
          data: { openSpots: { increment: 1 } },
        });
      }
    });
  }

  private static async lock(
    tx: AppTransactionClient,
    bookingId: string,
  ): Promise<JoinCheckRow> {
    await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      select: {
        ...LISTING_SELECT,
        attendees: { select: { userId: true, email: true } },
      },
    });
    if (!booking) throw notFound("Event");
    return booking;
  }
}
