import {
  BookingStatus,
  Prisma,
  PublicAgreementRole,
  PublicAgreementStatus,
} from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { ON_LIST } from "../booking/attendee.where";
import { notFound } from "../../utils/errors";
import { bookingCache } from "../../utils/cache-namespaces";

/** Answers still to come: a party who hasn't answered, or terms to accept. */
export const OPEN_STATUSES: PublicAgreementStatus[] = [
  PublicAgreementStatus.pending,
  PublicAgreementStatus.countered,
];

/** A request that ended without a public event: said no, or no answer. */
export const ENDED_STATUSES: PublicAgreementStatus[] = [
  PublicAgreementStatus.declined,
  PublicAgreementStatus.expired,
];

const AGREEMENT_SELECT = {
  id: true,
  bookingId: true,
  partyId: true,
  role: true,
  status: true,
  proposedOpenSpots: true,
  proposedNotes: true,
  reason: true,
  deadlineAt: true,
  remindedAt: true,
  answeredAt: true,
  party: { select: { name: true } },
} satisfies Prisma.PublicEventAgreementSelect;

/** The booking as the agreement reads it: who booked, where, its listing. */
const BOOKING_SELECT = {
  id: true,
  userId: true,
  status: true,
  startAt: true,
  guestCount: true,
  user: { select: { name: true } },
  publicListing: {
    select: {
      name: true,
      description: true,
      openSpots: true,
      notes: true,
      agreedAt: true,
      payBy: true,
    },
  },
  event: {
    select: {
      name: true,
      template: { select: { ownerId: true } },
      venueTransactions: {
        where: { status: "approved", included: true },
        orderBy: { createdAt: "asc" },
        select: { venue: { select: { name: true, mayorId: true } } },
      },
    },
  },
  venueTransactions: {
    where: { included: true },
    orderBy: { createdAt: "asc" },
    select: { venue: { select: { name: true, mayorId: true } } },
  },
  _count: { select: { attendees: { where: ON_LIST } } },
  publicAgreements: { select: AGREEMENT_SELECT, orderBy: { role: "asc" } },
} satisfies Prisma.BookingSelect;

export type AgreementBooking = Prisma.BookingGetPayload<{
  select: typeof BOOKING_SELECT;
}>;
export type AgreementRow = AgreementBooking["publicAgreements"][number];

export type Party = { partyId: string; role: PublicAgreementRole };

const read = (client: AppTransactionClient, bookingId: string) =>
  client.booking.findUnique({
    where: { id: bookingId },
    select: BOOKING_SELECT,
  });

export default class PublicAgreementRepo {
  static async findBooking(bookingId: string) {
    return read(prisma, bookingId);
  }

  static async findAgreement(id: string) {
    return prisma.publicEventAgreement.findUnique({
      where: { id },
      select: { id: true, bookingId: true, partyId: true },
    });
  }

  /** What waits for this person's answer, soonest deadline first. */
  static async listForParty(partyId: string) {
    return prisma.publicEventAgreement.findMany({
      where: { partyId, status: PublicAgreementStatus.pending },
      orderBy: { deadlineAt: "asc" },
      select: { id: true, bookingId: true },
    });
  }

  /**
   * Asks every party (again): each becomes pending with a new deadline, and
   * the listing waits. Parties who no longer have to agree are dropped.
   */
  static async request(bookingId: string, parties: Party[], deadlineAt: Date) {
    await prisma.$transaction(async (tx) => {
      await tx.publicEventAgreement.deleteMany({
        where: {
          bookingId,
          partyId: { notIn: parties.map((p) => p.partyId) },
        },
      });
      for (const { partyId, role } of parties) {
        const fresh = {
          role,
          status: PublicAgreementStatus.pending,
          proposedOpenSpots: null,
          proposedNotes: null,
          reason: null,
          deadlineAt,
          remindedAt: null,
          answeredAt: null,
        };
        await tx.publicEventAgreement.upsert({
          where: { bookingId_partyId: { bookingId, partyId } },
          create: { bookingId, partyId, ...fresh },
          update: fresh,
        });
      }
      await tx.bookingPublicListing.update({
        where: { bookingId },
        data: { agreedAt: null, payBy: null },
      });
    });
    await bookingCache.invalidateAll();
  }

  /** Nobody else to ask, or everyone agreed: listed, and the time to pay. */
  static async markAgreed(
    tx: AppTransactionClient,
    bookingId: string,
    now: Date,
    payBy: Date | null,
  ) {
    await tx.bookingPublicListing.update({
      where: { bookingId },
      data: { agreedAt: now, payBy },
    });
    if (payBy) {
      await tx.booking.updateMany({
        where: { id: bookingId, status: BookingStatus.pending },
        data: { expiresAt: payBy },
      });
    }
  }

  static async agreeNow(bookingId: string, now: Date, payBy: Date | null) {
    await prisma.$transaction((tx) =>
      this.markAgreed(tx, bookingId, now, payBy),
    );
    await bookingCache.invalidateAll();
  }

  /** The event went private while waiting: nobody has to answer any more. */
  static async dropOpen(
    bookingId: string,
    client: AppTransactionClient = prisma,
  ) {
    const { count } = await client.publicEventAgreement.deleteMany({
      where: { bookingId, status: { in: OPEN_STATUSES } },
    });
    return count;
  }

  /**
   * Unpaid bookings whose request ended (said no, or no answer) at or before
   * `endedBy`, with nothing asked since: the time to book as private or ask
   * again is over.
   */
  static async decideOverdue(endedBy: Date) {
    return prisma.booking.findMany({
      where: {
        status: BookingStatus.pending,
        publicListing: { is: null },
        publicAgreements: {
          some: { status: { in: ENDED_STATUSES } },
          none: {
            OR: [
              { status: { in: OPEN_STATUSES } },
              { status: { in: ENDED_STATUSES }, answeredAt: { gt: endedBy } },
              {
                status: { in: ENDED_STATUSES },
                answeredAt: null,
                deadlineAt: { gt: endedBy },
              },
            ],
          },
        },
      },
      select: {
        id: true,
        userId: true,
        startAt: true,
        event: { select: { name: true } },
      },
    });
  }

  /**
   * Runs `change` with the booking under its row lock (the one guest-list
   * changes take), then retires the cached booking.
   */
  static async locked<T>(
    bookingId: string,
    change: (tx: AppTransactionClient, booking: AgreementBooking) => Promise<T>,
  ): Promise<T> {
    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
      const booking = await read(tx, bookingId);
      if (!booking) throw notFound("Booking");
      return change(tx, booking);
    });
    await bookingCache.invalidateAll();
    return result;
  }

  static async setAnswer(
    tx: AppTransactionClient,
    id: string,
    data: Prisma.PublicEventAgreementUpdateInput,
  ) {
    await tx.publicEventAgreement.update({ where: { id }, data });
  }

  /** Everyone who had agreed is asked again (changed terms). */
  static async reaskAgreed(
    tx: AppTransactionClient,
    bookingId: string,
    exceptId: string,
    deadlineAt: Date,
  ) {
    return tx.publicEventAgreement.updateManyAndReturn({
      where: {
        bookingId,
        id: { not: exceptId },
        status: PublicAgreementStatus.agreed,
      },
      data: {
        status: PublicAgreementStatus.pending,
        answeredAt: null,
        remindedAt: null,
        deadlineAt,
      },
      select: { partyId: true },
    });
  }

  static async updateListing(
    tx: AppTransactionClient,
    bookingId: string,
    data: Prisma.BookingPublicListingUpdateInput,
  ) {
    await tx.bookingPublicListing.update({ where: { bookingId }, data });
  }

  static async deleteListing(tx: AppTransactionClient, bookingId: string) {
    await tx.bookingPublicListing.deleteMany({ where: { bookingId } });
  }

  /** Answers or terms whose deadline passed. */
  static async overdue(now: Date) {
    return prisma.publicEventAgreement.findMany({
      where: { status: { in: OPEN_STATUSES }, deadlineAt: { lt: now } },
      select: { id: true, bookingId: true },
    });
  }

  /** Pending answers to remind about: asked at or before `askedBy`. */
  static async toRemind(now: Date, remindAfterMs: number, answerMs: number) {
    // Asked `answerMs` before the deadline; remind `remindAfterMs` after that.
    const cutoff = new Date(now.getTime() + answerMs - remindAfterMs);
    return prisma.publicEventAgreement.findMany({
      where: {
        status: PublicAgreementStatus.pending,
        remindedAt: null,
        deadlineAt: { lte: cutoff, gt: now },
      },
      select: { id: true, bookingId: true, partyId: true, deadlineAt: true },
    });
  }

  static async markReminded(id: string, now: Date) {
    const { count } = await prisma.publicEventAgreement.updateMany({
      where: { id, remindedAt: null },
      data: { remindedAt: now },
    });
    return count === 1;
  }

  /** Unpaid bookings whose time to pay after the agreement is over. */
  static async payOverdue(now: Date) {
    return prisma.booking.findMany({
      where: {
        status: BookingStatus.pending,
        publicListing: { is: { agreedAt: { not: null }, payBy: { lt: now } } },
      },
      select: {
        id: true,
        userId: true,
        startAt: true,
        event: { select: { name: true } },
      },
    });
  }
}
