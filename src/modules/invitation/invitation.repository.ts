import { EventStatus, InviteStatus, Prisma } from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { bookingCache } from "../../utils/cache-namespaces";
import { ON_LIST } from "../booking/attendee.where";
import { QUALIFYING } from "../place/place-access.repository";
import { PARTICIPANT_GRACE_MS } from "../place/place-access";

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
export const EVENT_PLACE = {
  id: true,
  name: true,
  eventCategory: true,
  eventStatus: true,
  endAt: true,
  template: { select: { images: FIRST_PHOTO } },
  // Never its street address: PlaceAccessSvc answers for that (api#840).
  place: { select: { name: true, city: true } },
  venueTransactions: {
    where: { status: "approved", included: true },
    orderBy: { createdAt: "asc" },
    take: 1,
    select: { venue: VENUE },
  },
} satisfies Prisma.EventSelect;

/** The booking's own venue line, which comes first. */
export const BOOKING_VENUE = {
  where: { included: true },
  orderBy: { createdAt: "asc" },
  take: 1,
  select: { venue: VENUE },
} satisfies Prisma.Booking$venueTransactionsArgs;

/**
 * A yes that an account may still be linked to, also after the event started:
 * for as long as its guests may see the address (api#840). Read from the rows
 * as they are when it is written, so nothing cancelled in between is linked.
 */
export const linkableYes = (now: Date) =>
  ({
    inviteStatus: InviteStatus.accepted,
    booking: {
      status: { in: QUALIFYING },
      event: {
        eventStatus: { not: EventStatus.cancelled },
        endAt: { gt: new Date(now.getTime() - PARTICIPANT_GRACE_MS) },
      },
    },
  }) satisfies Prisma.BookingAttendeeWhereInput;

/** One guest's invitation, with what its page may show and its rules read. */
const INVITATION_SELECT = {
  id: true,
  userId: true,
  email: true,
  firstName: true,
  inviteStatus: true,
  invitedAt: true,
  respondedAt: true,
  checkedIn: true,
  user: { select: { email: true } },
  booking: {
    select: {
      id: true,
      userId: true,
      status: true,
      startAt: true,
      endAt: true,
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
          select: {
            id: true,
            userId: true,
            email: true,
            firstName: true,
            // A guest picked from the app has no email on the list: their
            // account's address carries the invitation email too.
            user: { select: { email: true } },
          },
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
    linkUserId?: string,
  ) {
    // Connecting an account only while none holds the guest.
    const { count } = await tx.bookingAttendee.updateMany({
      where: {
        id: attendeeId,
        ...ON_LIST,
        invitedAt: null,
        ...(linkUserId ? { userId: null } : {}),
      },
      data: {
        invitationTokenHash: tokenHash,
        invitedAt: now,
        ...(linkUserId ? { userId: linkUserId } : {}),
      },
    });
    return count === 1;
  }

  /**
   * The FoxPassport account with this email, verified or not: an unverified
   * account can't sign in until its owner enters the code sent to that
   * inbox, so nobody else can read what reaches it.
   */
  static async findUserByEmail(email: string) {
    return prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true, email: true },
    });
  }

  /** Their "You're invited" notice no longer needs action once answered. */
  static async markInvitationNoticeRead(userId: string, attendeeId: string) {
    await prisma.notification.updateMany({
      where: {
        userId,
        type: "BOOKING_INVITATION",
        isRead: false,
        metadata: { path: ["attendeeId"], equals: attendeeId },
      },
      data: { isRead: true },
    });
  }

  /**
   * The booker's unread notices of this guest's earlier answers: a new answer
   * replaces them, so the booker sees one notice per guest, with the last
   * answer, however often the guest changed their mind.
   */
  static async withdrawUnreadAnswerNotices(userId: string, attendeeId: string) {
    await prisma.notification.deleteMany({
      where: {
        userId,
        type: {
          in: ["BOOKING_INVITATION_ACCEPTED", "BOOKING_INVITATION_DECLINED"],
        },
        isRead: false,
        metadata: { path: ["attendeeId"], equals: attendeeId },
      },
    });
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

  /**
   * Links an account to a yes already given. The answer and its time stay as
   * they were. Only while no account holds it, so one of two wins.
   */
  static async linkAccepted(
    attendeeId: string,
    userId: string,
    now: Date,
    tx: AppTransactionClient = prisma,
  ) {
    const { count } = await tx.bookingAttendee.updateMany({
      where: { id: attendeeId, userId: null, ...linkableYes(now) },
      data: { userId },
    });
    return count === 1;
  }

  /** Whether an approved account can be given a place on this booking now. */
  static async canHold(
    userId: string,
    bookingId: string,
    tx: AppTransactionClient,
  ) {
    const user = await tx.user.findFirst({
      where: {
        id: userId,
        isEmailVerified: true,
        deletedAt: null,
        bookingAttendees: { none: { bookingId, ...ON_LIST } },
      },
      select: { id: true },
    });
    return user !== null;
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
   * email: still on the list, before the event (or after a yes, until a day
   * after it ends), never on the account's own booking or one it is already a
   * guest of.
   */
  static async linkByEmail(
    userId: string,
    email: string,
    now: Date,
    tx: AppTransactionClient = prisma,
  ) {
    return tx.bookingAttendee.updateManyAndReturn({
      where: {
        ...ON_LIST,
        userId: null,
        email: { equals: email, mode: "insensitive" },
        booking: {
          userId: { not: userId },
          attendees: { none: { userId } },
        },
        // Before the event, or after for a guest who turned up, whose stamp
        // waits for their account (api#571).
        AND: [
          {
            OR: [
              { checkedIn: true },
              { booking: { startAt: { gt: now } } },
              // Said yes: their address is still theirs to see (api#840).
              linkableYes(now),
            ],
          },
        ],
      },
      data: { userId },
      select: { id: true, bookingId: true, checkedIn: true },
    });
  }

  /** Of these guests, those who said yes to an event that is still on. */
  static async findAccepted(ids: string[], tx: AppTransactionClient = prisma) {
    if (!ids.length) return [];
    return tx.bookingAttendee.findMany({
      where: {
        id: { in: ids },
        inviteStatus: "accepted",
        booking: { status: { not: "cancelled" } },
      },
      select: INVITATION_SELECT,
    });
  }

  static async findUserEmail(userId: string) {
    return prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, isEmailVerified: true, deletedAt: true },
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

/** What the guest's letter adds to the invitation: stamp and personal code. */
export async function findLetterExtras(attendeeId: string) {
  return prisma.bookingAttendee.findUnique({
    where: { id: attendeeId },
    select: {
      lastName: true,
      user: { select: { personalCode: true } },
      stamp: {
        select: { locationName: true, eventDate: true },
      },
    },
  });
}
