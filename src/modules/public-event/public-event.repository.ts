import { BookingStatus, EventStatus, Prisma } from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { notFound } from "../../utils/errors";
import { bookingCache } from "../../utils/cache-namespaces";
import { ON_LIST } from "../booking/attendee.where";

/** Paid bookings whose event is still to come (as PlaceLocationRepo reads it). */
export const LISTED_STATUSES: BookingStatus[] = [
  BookingStatus.confirmed,
  BookingStatus.active,
];

/** The first photo people can see: public and not deleted (api#601). */
const FIRST_PHOTO = {
  where: { isPrivate: false, deletedAt: null },
  orderBy: { createdAt: "asc" },
  take: 1,
  select: { url: true },
} as const;

const VENUE = {
  select: { name: true, city: true, address: true, images: FIRST_PHOTO },
} as const;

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
    select: {
      name: true,
      description: true,
      openSpots: true,
      notes: true,
      agreedAt: true,
    },
  },
  event: {
    select: {
      id: true,
      name: true,
      eventStatus: true,
      // Never its street address: PlaceAccessSvc answers for that (api#840).
      place: { select: { name: true, city: true } },
      // The package's photo comes first (api#601).
      template: { select: { images: FIRST_PHOTO } },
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

export type JoinedPlace = { id: string; askedToStayAt: Date | null };

/** Search and filters on the free events list (api#601). */
export type ListFilters = {
  q?: string;
  city?: string;
  from?: Date;
  /** Exclusive: events starting before this. */
  to?: Date;
};

export type JoinCheckRow = PublicEventRow & {
  attendees: { userId: string | null; email: string | null }[];
};

export default class PublicEventRepo {
  /** Public events with a spot left, soonest first. */
  static async list(
    now: Date,
    skip: number,
    take: number,
    hiddenHostIds: string[] = [],
    filters: ListFilters = {},
  ) {
    const { q, city, from, to } = filters;
    const insensitive = (value: string) => ({
      equals: value,
      mode: "insensitive" as const,
    });
    const where: Prisma.BookingWhereInput = {
      ...listedWhere(now),
      publicListing: {
        openSpots: { gt: 0 },
        agreedAt: { not: null },
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: "insensitive" } },
                { description: { contains: q, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      ...(hiddenHostIds.length ? { userId: { notIn: hiddenHostIds } } : {}),
      // Where it is: the event's Place, else a venue line (api#601).
      ...(city
        ? {
            OR: [
              { event: { place: { city: insensitive(city) } } },
              {
                venueTransactions: {
                  some: { included: true, venue: { city: insensitive(city) } },
                },
              },
              {
                event: {
                  venueTransactions: {
                    some: {
                      status: "approved",
                      included: true,
                      venue: { city: insensitive(city) },
                    },
                  },
                },
              },
            ],
          }
        : {}),
      ...(from || to
        ? {
            AND: [
              ...(from ? [{ startAt: { gte: from } }] : []),
              ...(to ? [{ startAt: { lt: to } }] : []),
            ],
          }
        : {}),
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

  /**
   * One booking, public or not: the service lets the people who joined read
   * it after it turned private (api#577), and answers "not found" to others.
   */
  static async find(bookingId: string) {
    return prisma.booking.findUnique({
      where: { id: bookingId },
      select: LISTING_SELECT,
    });
  }

  /** This citizen's place on the booking, if they joined from the list. */
  static async findJoined(bookingId: string, userId: string) {
    return prisma.bookingAttendee.findFirst({
      where: { bookingId, userId, joinedAt: { not: null } },
      select: {
        ticketCode: true,
        askedToStayAt: true,
        staysAfterPrivate: true,
      },
    });
  }

  /**
   * After the event turned private: the people who joined and haven't been
   * asked yet, marked as asked now, so each is asked once. Returns who to
   * tell.
   */
  static async askToStay(bookingId: string, now: Date) {
    const asked = await prisma.$transaction(async (tx) => {
      const rows = await tx.bookingAttendee.findMany({
        where: {
          bookingId,
          joinedAt: { not: null },
          askedToStayAt: null,
          userId: { not: null },
        },
        select: { id: true, userId: true },
      });
      if (rows.length > 0) {
        await tx.bookingAttendee.updateMany({
          where: { id: { in: rows.map((r) => r.id) } },
          data: { askedToStayAt: now },
        });
      }
      return rows.map((r) => r.userId!);
    });
    if (asked.length > 0) await bookingCache.invalidateAll();
    return asked;
  }

  /**
   * Records that the citizen still goes. `check` sees the booking and their
   * place under the booking's row lock.
   */
  static async stay(
    bookingId: string,
    userId: string,
    check: (booking: JoinCheckRow, place: JoinedPlace | null) => void,
  ) {
    await prisma.$transaction(async (tx) => {
      const booking = await this.lock(tx, bookingId);
      const place = await this.joinedPlace(tx, bookingId, userId);
      check(booking, place);
      await tx.bookingAttendee.update({
        where: { id: place!.id },
        data: { staysAfterPrivate: true },
      });
    });
    await bookingCache.invalidateAll();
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
    const joined = await prisma.$transaction(async (tx) => {
      const booking = await this.lock(tx, bookingId);
      check(booking);
      const created = await tx.bookingAttendee.create({
        data: { ...attendee, bookingId },
        select: { ticketCode: true },
      });
      await tx.bookingPublicListing.update({
        where: { bookingId },
        data: { openSpots: { decrement: 1 } },
      });
      return created;
    });
    // GET /bookings/:id is cached; the host and the door read the list there.
    await bookingCache.invalidateAll();
    return joined;
  }

  /**
   * Takes the citizen off the list and gives the spot back, if the event is
   * still public. `check` sees the booking under the same row lock.
   */
  static async leave(
    bookingId: string,
    userId: string,
    check: (booking: JoinCheckRow, place: JoinedPlace | null) => void,
  ) {
    await prisma.$transaction(async (tx) => {
      const booking = await this.lock(tx, bookingId);
      const place = await this.joinedPlace(tx, bookingId, userId);
      check(booking, place);
      await tx.bookingAttendee.delete({ where: { id: place!.id } });
      // Kept for the host's "Left" count (api#601).
      await tx.publicEventDeparture.create({
        data: {
          bookingId,
          userId,
          afterTurnedPrivate: place!.askedToStayAt !== null,
        },
      });
      if (booking.publicListing) {
        await tx.bookingPublicListing.update({
          where: { bookingId },
          data: { openSpots: { increment: 1 } },
        });
      }
    });
    await bookingCache.invalidateAll();
  }

  private static joinedPlace(
    tx: AppTransactionClient,
    bookingId: string,
    userId: string,
  ): Promise<JoinedPlace | null> {
    return tx.bookingAttendee.findFirst({
      where: { bookingId, userId, joinedAt: { not: null } },
      select: { id: true, askedToStayAt: true },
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
        attendees: { where: ON_LIST, select: { userId: true, email: true } },
      },
    });
    if (!booking) throw notFound("Event");
    return booking;
  }

  /** How many left a public event on their own (api#601). */
  static leftCount(bookingId: string) {
    return prisma.publicEventDeparture.count({ where: { bookingId } });
  }
}
