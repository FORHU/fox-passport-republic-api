import { AppError } from "../../utils/errors";
import { recordAuditOrRefuse, type AuditActor } from "../audit/audit.service";
import EventChatSvc from "../event-chat/event-chat.service";
import NotificationService from "../notifications/user-notification.service";
import PassportSvc from "../passport/passport.service";
import InvitationRepo, { InvitationRow } from "./invitation.repository";
import InvitationClaimRepo from "./invitation-claim.repository";

/**
 * Which account may hold an invitation (decided 2026-12-20, api#840). The
 * account whose verified email was invited links it by itself. Any other
 * verified account only asks: the citizen who booked approves or declines, and
 * until then nothing is linked, so the invited guest can still take it.
 */

/**
 * How the signed-in account stands to an invitation:
 * - `linked`: it holds it;
 * - `available`: answering yes links it;
 * - `needs_approval`: answering yes asks the booker;
 * - `pending`: the booker was asked;
 * - `declined`: the booker said no. Final, until they send a new link;
 * - null: signed out, another account holds it, or this one never can (the
 *   booker, someone already on the booking, an unverified email).
 */
export type AccountLink =
  "linked" | "available" | "needs_approval" | "pending" | "declined";

export type ClaimDecision = "approved" | "declined";

/** "ana.cruz@company.com" → "a***@company.com"; the domain stays readable. */
export const maskEmail = (email: string | null) => {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  if (at < 1) return null;
  return `${email[0]}***${email.slice(at)}`;
};

const notFound = () =>
  new AppError("This request was not found.", 404, "CLAIM_NOT_FOUND");

const quietly = (what: string, work: Promise<unknown>) => {
  work.catch((e) => console.error(what, e));
};

export default class InvitationClaimSvc {
  /**
   * Whether this account can take the invitation, and whether it has to ask.
   * Null when it never can: the citizen who booked, someone already on the
   * booking, or an account that is closed or has no verified email.
   */
  static async rightOf(
    guest: Pick<InvitationRow, "email" | "userId"> & {
      booking: { id: string; userId: string };
    },
    userId: string,
  ): Promise<"own_email" | "ask" | null> {
    if (guest.userId || guest.booking.userId === userId) return null;
    const user = await InvitationRepo.findUserEmail(userId);
    if (!user?.isEmailVerified || user.deletedAt) return null;
    if (await InvitationRepo.isOnBooking(guest.booking.id, userId)) return null;
    return guest.email?.toLowerCase() === user.email.toLowerCase()
      ? "own_email"
      : "ask";
  }

  static async accountLink(
    guest: InvitationRow,
    userId: string | undefined,
  ): Promise<AccountLink | null> {
    if (!userId) return null;
    if (guest.userId === userId) return "linked";
    const right = await this.rightOf(guest, userId);
    if (!right) return null;
    if (right === "own_email") return "available";
    const claim = await InvitationClaimRepo.find(guest.id, userId);
    // Approved but not linked can't be: both are written together.
    return claim && claim.status !== "approved"
      ? claim.status
      : "needs_approval";
  }

  /** Asks the booker, once. False when the invitation can't be taken. */
  static async ask(guest: InvitationRow, userId: string) {
    const { free, newId: claimId } = await InvitationClaimRepo.open(
      guest.id,
      userId,
      new Date(),
    );
    if (!claimId) return free;
    const name = guest.firstName || "a guest";
    quietly(
      `Booker ${guest.booking.userId} was not told of a claim`,
      NotificationService.create({
        userId: guest.booking.userId,
        type: "BOOKING_INVITATION_CLAIM",
        title: `Is this ${name}?`,
        message: `Someone with a different email wants to use ${name}'s invitation to ${guest.booking.event?.name ?? "your event"}. Approve or decline it in your guest list.`,
        metadata: {
          bookingId: guest.booking.id,
          attendeeId: guest.id,
          claimId,
        },
      }),
    );
    return true;
  }

  static withdraw(guest: InvitationRow, userId: string) {
    return InvitationClaimRepo.withdraw(guest.id, userId);
  }

  /** What waits for the booker. Emails masked: they belong to someone else. */
  static async listForBooker(bookingId: string, userId: string) {
    if ((await InvitationClaimRepo.bookerOf(bookingId)) !== userId) {
      throw new AppError("Booking not found", 404);
    }
    const rows = await InvitationClaimRepo.listOpen(bookingId, new Date());
    return rows.map((c) => ({
      id: c.id,
      attendeeId: c.attendeeId,
      guestName: `${c.attendee.firstName} ${c.attendee.lastName}`.trim(),
      requester: {
        name: c.user.name,
        photo: c.user.imgId,
        email: maskEmail(c.user.email),
      },
      requestedAt: c.createdAt,
    }));
  }

  /**
   * The booker's answer. An approval links the account in the same write, and
   * only if the invitation is still open: nobody's account holds it, the guest
   * is still on the list and said yes, and the event isn't cancelled or over.
   * The guest's own answer never changes. Not recorded means not decided.
   * The same decision again is fine; the opposite one is refused.
   */
  static async decide(
    claimId: string,
    decision: ClaimDecision,
    actor: AuditActor,
  ) {
    const claim = await InvitationClaimRepo.findById(claimId);
    const booking = claim?.attendee.booking;
    if (!claim || !booking || booking.userId !== actor.userId) throw notFound();

    const { bookingId } = claim.attendee;
    const now = new Date();
    const written = await InvitationClaimRepo.transaction(async (tx) => {
      await InvitationClaimRepo.lockBooking(bookingId, tx);
      if (!(await InvitationClaimRepo.decide(claimId, decision, now, tx))) {
        return false;
      }
      if (decision === "approved") {
        const linked =
          (await InvitationRepo.canHold(claim.userId, bookingId, tx)) &&
          (await InvitationRepo.linkAccepted(
            claim.attendeeId,
            claim.userId,
            now,
            tx,
          ));
        if (!linked) {
          throw new AppError(
            "This invitation can't be given to that account any more.",
            409,
            "CLAIM_CLOSED",
          );
        }
      }
      await recordAuditOrRefuse(
        {
          actorId: actor.userId,
          actorEmail: actor.email,
          action: `invitationClaim.${decision}`,
          targetId: claim.attendeeId,
          outcome: "allowed",
          metadata: { claimId, bookingId, requesterId: claim.userId },
        },
        tx,
      );
      return true;
    });

    if (!written) {
      const current = await InvitationClaimRepo.findById(claimId);
      if (!current) throw notFound();
      if (current.status !== decision) {
        throw new AppError(
          "This request was already answered.",
          409,
          "CLAIM_DECIDED",
        );
      }
      return { id: claimId, status: decision };
    }

    quietly(
      `Claim notice ${claimId} not marked read`,
      InvitationClaimRepo.markNoticesRead(actor.userId, claimId),
    );
    if (decision === "approved") {
      await InvitationRepo.invalidate();
      // Checked in before any account held it: the stamp was waiting.
      if (claim.attendee.checkedIn) await PassportSvc.stampGuests(bookingId);
      await EventChatSvc.sync(bookingId);
    }
    const event = booking.event?.name ?? "the event";
    quietly(
      `Account ${claim.userId} was not told about claim ${claimId}`,
      NotificationService.create({
        userId: claim.userId,
        ...(decision === "approved"
          ? {
              type: "BOOKING_INVITATION_CLAIM_APPROVED",
              title: "Your invitation is ready",
              message: `The host approved your account for ${event}. Open the invitation to see the details.`,
            }
          : {
              type: "BOOKING_INVITATION_CLAIM_DECLINED",
              title: "Invitation not approved",
              message: `The host didn't approve your account for ${event}. Sign in with the invited email, or ask them to send a new invitation.`,
            }),
        metadata: { bookingId, attendeeId: claim.attendeeId },
      }),
    );
    return { id: claimId, status: decision };
  }
}
