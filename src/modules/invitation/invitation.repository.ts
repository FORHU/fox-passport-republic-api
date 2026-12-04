import { InviteStatus, Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { bookingCache } from "../../utils/cache-namespaces";
import { ON_LIST } from "../booking/attendee.where";

const VENUE = { select: { name: true, city: true, address: true } } as const;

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
      user: { select: { name: true } },
      event: {
        select: {
          name: true,
          place: { select: { name: true, city: true, addressLine: true } },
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
        user: { select: { name: true } },
        event: { select: { name: true } },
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
  static async claim(attendeeId: string, tokenHash: string, now: Date) {
    const { count } = await prisma.bookingAttendee.updateMany({
      where: { id: attendeeId, ...ON_LIST, invitedAt: null },
      data: {
        invitationTokenHash: tokenHash,
        invitedAt: now,
      },
    });
    return count === 1;
  }

  /** A new link for a guest already invited; the old one stops working. */
  static async replaceToken(attendeeId: string, tokenHash: string, now: Date) {
    const { count } = await prisma.bookingAttendee.updateMany({
      where: { id: attendeeId, ...ON_LIST, invitedAt: { not: null } },
      data: {
        invitationTokenHash: tokenHash,
        invitedAt: now,
      },
    });
    await bookingCache.invalidateAll();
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
  ) {
    // Linking only while no account holds it, so two claims at once can't
    // both win.
    const { count } = await prisma.bookingAttendee.updateMany({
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
    await bookingCache.invalidateAll();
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

  static async invalidate() {
    await bookingCache.invalidateAll();
  }
}
