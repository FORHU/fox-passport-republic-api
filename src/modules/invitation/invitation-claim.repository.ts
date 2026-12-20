import { InvitationClaimStatus } from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import InvitationRepo, { linkableYes } from "./invitation.repository";

/** An open request, and the invitation it asks for. */
const CLAIM_SELECT = {
  id: true,
  attendeeId: true,
  userId: true,
  status: true,
  createdAt: true,
  attendee: {
    select: {
      firstName: true,
      lastName: true,
      checkedIn: true,
      bookingId: true,
      booking: {
        select: {
          userId: true,
          startAt: true,
          event: { select: { name: true } },
        },
      },
    },
  },
} as const;

export default class InvitationClaimRepo {
  static async find(attendeeId: string, userId: string) {
    return prisma.invitationClaim.findUnique({
      where: { attendeeId_userId: { attendeeId, userId } },
      select: { status: true },
    });
  }

  static async findById(id: string) {
    return prisma.invitationClaim.findUnique({
      where: { id },
      select: CLAIM_SELECT,
    });
  }

  /**
   * Opens a request, once per account and invitation: asking again, or after a
   * no, changes nothing. Only for a yes nobody's account holds yet. Returns
   * whether it can be asked for, and the new request's id.
   */
  static async open(attendeeId: string, userId: string, now: Date) {
    const free = await prisma.bookingAttendee.count({
      where: { id: attendeeId, userId: null, ...linkableYes(now) },
    });
    if (!free) return { free: false, newId: null };
    const [row] = await prisma.invitationClaim.createManyAndReturn({
      data: [{ attendeeId, userId }],
      skipDuplicates: true,
      select: { id: true },
    });
    return { free: true, newId: row?.id ?? null };
  }

  /** The account no longer wants it. A decision already taken stays. */
  static async withdraw(attendeeId: string, userId: string) {
    await prisma.invitationClaim.deleteMany({
      where: { attendeeId, userId, status: InvitationClaimStatus.pending },
    });
  }

  /** A new link starts over: requests made with the old one go with it. */
  static async clear(attendeeId: string, tx: AppTransactionClient) {
    await tx.invitationClaim.deleteMany({ where: { attendeeId } });
  }

  /** The requests the booker can still approve, oldest first. */
  static async listOpen(bookingId: string, now: Date) {
    return prisma.invitationClaim.findMany({
      where: {
        status: InvitationClaimStatus.pending,
        user: { deletedAt: null, isEmailVerified: true },
        attendee: { bookingId, userId: null, ...linkableYes(now) },
      },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        attendeeId: true,
        createdAt: true,
        attendee: { select: { firstName: true, lastName: true } },
        user: { select: { name: true, imgId: true, email: true } },
      },
    });
  }

  static async bookerOf(bookingId: string) {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: { userId: true },
    });
    return booking?.userId ?? null;
  }

  /** Answers an open request. False when it was answered already. */
  static async decide(
    id: string,
    status: "approved" | "declined",
    now: Date,
    tx: AppTransactionClient,
  ) {
    const { count } = await tx.invitationClaim.updateMany({
      where: { id, status: InvitationClaimStatus.pending },
      data: { status, decidedAt: now },
    });
    return count === 1;
  }

  /**
   * Makes decisions on one booking wait for each other, so one account can't
   * be given two of its invitations at the same moment.
   */
  static async lockBooking(bookingId: string, tx: AppTransactionClient) {
    await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
  }

  /** The booker's notice about this request needs nothing now. */
  static async markNoticesRead(userId: string, claimId: string) {
    await prisma.notification.updateMany({
      where: {
        userId,
        type: "BOOKING_INVITATION_CLAIM",
        isRead: false,
        metadata: { path: ["claimId"], equals: claimId },
      },
      data: { isRead: true },
    });
  }

  static transaction = InvitationRepo.transaction;
}
