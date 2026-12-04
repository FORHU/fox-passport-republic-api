import { InviteStatus, Prisma } from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { bookingCache } from "../../utils/cache-namespaces";
import { ON_LIST } from "../booking/attendee.where";

/** The first public photo, for the invitation email's picture (api#570). */
const FIRST_PHOTO = {
  where: { isPrivate: false, deletedAt: null },
  orderBy: { createdAt: "asc" },
  take: 1,
  select: { url: true },
} as const;

const VENUE = {
  select: { name: true, city: true, address: true, images: FIRST_PHOTO },
} as const;

/**
 * The event's name, kind and where it is: its Place, else its own venue,
 * and its package's photo.
 */
const EVENT_PLACE = {
  name: true,
  eventCategory: true,
  template: { select: { images: FIRST_PHOTO } },
  place: { select: { name: true, city: true, addressLine: true } },
  venueTransactions: {
    where: { status: "approved", included: true },
    orderBy: { createdAt: "asc" },
    take: 1,
    select: { venue: VENUE },
  },
} satisfies Prisma.EventSelect;

/** The booking's own venue line, which comes first. */
const BOOKING_VENUE = {
  where: { included: true },
  orderBy: { createdAt: "asc" },
  take: 1,
  select: { venue: VENUE },
} satisfies Prisma.Booking$venueTransactionsArgs;

/** One guest's invitation, with what its page may show and its rules read. */
const INVITATION_SELECT = {
  id: true,
  userId: true,
  email: true,
  firstName: true,
  inviteStatus: true,
  invitedAt: true,
  respondedAt: true,
  booking: {
    select: {
      id: true,
      userId: true,
      status: true,
      startAt: true,
      user: { select: { name: true, email: true, imgId: true } },
      event: { select: EVENT_PLACE },
      venueTransactions: BOOKING_VENUE,
    },
  },
} satisfies Prisma.BookingAttendeeSelect;

export type InvitationRow = Prisma.BookingAttendeeGetPayload<{
  select: typeof INVITATION_SELECT;
}>;

export default class InvitationRepo {
  /**
   * A booking and the guests on it not invited yet. People who joined a
   * public event invited themselves, so they are never sent one.
   */
  static async findForSending(bookingId: string) {
    return prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        id: true,
        userId: true,
        status: true,
        startAt: true,
        isGuestListLocked: true,
        user: { select: { name: true, imgId: true } },
        event: { select: EVENT_PLACE },
        venueTransactions: BOOKING_VENUE,
        attendees: {
          where: { ...ON_LIST, invitedAt: null, joinedAt: null },
          select: { id: true, userId: true, email: true, firstName: true },
        },
      },
    });
  }

  /**
   * Gives a guest their first invitation, once: two sends at the same moment
   * can't both claim the same guest.
   */
  static async claim(
    attendeeId: string,
    tokenHash: string,
    now: Date,
    tx: AppTransactionClient = prisma,
  ) {
    const { count } = await tx.bookingAttendee.updateMany({
      where: { id: attendeeId, ...ON_LIST, invitedAt: null },
      data: {
        invitationTokenHash: tokenHash,
        invitedAt: now,
      },
    });
    return count === 1;
  }

  /** A new link for a guest already invited; the old one stops working. */
  static async replaceToken(
    attendeeId: string,
    tokenHash: string,
    now: Date,
    tx: AppTransactionClient = prisma,
  ) {
    const { count } = await tx.bookingAttendee.updateMany({
      where: { id: attendeeId, ...ON_LIST, invitedAt: { not: null } },
      data: {
        invitationTokenHash: tokenHash,
        invitedAt: now,
      },
    });
    return count === 1;
  }

  static async findByTokenHash(tokenHash: string) {
    return prisma.bookingAttendee.findUnique({
      where: { invitationTokenHash: tokenHash },
      select: INVITATION_SELECT,
    });
  }

  static async findById(attendeeId: string) {
    return prisma.bookingAttendee.findUnique({
      where: { id: attendeeId },
      select: INVITATION_SELECT,
    });
  }

  /**
   * Records a guest's answer, and links the account answering when that is
   * allowed. Never for a guest taken off the list.
   */
  static async answer(
    attendeeId: string,
    status: InviteStatus,
    now: Date,
    linkUserId?: string,
    tx: AppTransactionClient = prisma,
  ) {
    // Linking only while no account holds it, so two claims at once can't
    // both win.
    const { count } = await tx.bookingAttendee.updateMany({
      where: {
        id: attendeeId,
        ...ON_LIST,
        ...(linkUserId ? { userId: null } : {}),
      },
      data: {
        inviteStatus: status,
        respondedAt: now,
        ...(linkUserId ? { userId: linkUserId } : {}),
      },
    });
    return count === 1;
  }

  /** Whether this account is on the booking's guest list already. */
  static async isOnBooking(bookingId: string, userId: string) {
    const row = await prisma.bookingAttendee.findFirst({
      where: { bookingId, userId, ...ON_LIST },
      select: { id: true },
    });
    return row !== null;
  }

  /**
   * Links the email-only invitations to the account that just verified that
   * email: still on the list, before the event, never on the account's own
   * booking or one it is already a guest of.
   */
  static async linkByEmail(userId: string, email: string, now: Date) {
    const { count } = await prisma.bookingAttendee.updateMany({
      where: {
        ...ON_LIST,
        userId: null,
        email: { equals: email, mode: "insensitive" },
        booking: {
          startAt: { gt: now },
          userId: { not: userId },
          attendees: { none: { userId } },
        },
      },
      data: { userId },
    });
    if (count > 0) await bookingCache.invalidateAll();
    return count;
  }

  static async findUserEmail(userId: string) {
    return prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, isEmailVerified: true },
    });
  }

  /** Booking reads are cached; call after a write here commits. */
  static async invalidate() {
    await bookingCache.invalidateAll();
  }

  /**
   * Runs `fn` in one transaction, so an invitation and the email that
   * carries it (api#570) are written together or not at all.
   */
  static transaction<T>(fn: (tx: AppTransactionClient) => Promise<T>) {
    return prisma.$transaction(fn);
  }
}
