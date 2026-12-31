import EventChatSvc from "../event-chat/event-chat.service";
import crypto from "crypto";
import { BookingStatus, EventStatus, InviteStatus } from "@prisma/client";
import { AppError } from "../../utils/errors";
import NotificationService from "../notifications/user-notification.service";
import { AppTransactionClient } from "../../utils/prisma";
import { FRONTEND_URL } from "../../config";
import EmailOutboxSvc, {
  OutboxEmail,
} from "../email-outbox/email-outbox.service";
import InvitationRepo, {
  InvitationRow,
  findLetterExtras,
} from "./invitation.repository";
import InvitationClaimSvc, {
  AccountLink,
  maskEmail,
} from "./invitation-claim.service";
import InvitationClaimRepo from "./invitation-claim.repository";
import { renderLetter } from "./invitation-letter.pdf";
import PassportSvc from "../passport/passport.service";
import AppointmentAccess from "../appointment/appointment.access";
import PlaceAccessSvc from "../place/place-access.service";
import { QUALIFYING } from "../place/place-access.repository";
import { isParticipantWindowOpen } from "../place/place-access";

/**
 * Guest invitations (api#569). The guest record is the invitation: one per
 * guest, whichever way it reaches them. Its link carries a random token of its
 * own, never the door ticket; only the token's SHA-256 is kept, it stops
 * working when the booking starts (its start now, if it was moved), and a
 * resend replaces it.
 */

type Answer = "accepted" | "declined";

/** One answer for every link that doesn't work, so a link reveals nothing. */
const notFound = () =>
  new AppError("This invitation was not found.", 404, "INVITATION_NOT_FOUND");

const CLOSED_MESSAGE =
  "This event has started, so its invitation can no longer be answered.";

const closed = () => new AppError(CLOSED_MESSAGE, 409, "INVITATION_CLOSED");

type AddressView = {
  address: string | null;
  addressStatus: InvitationAddressStatus;
};

/**
 * The same refusal with what a guest still needs: while the event is on, who
 * runs the door, for when they stand in front of someone with a phone
 * (api#802); and after a yes at a private Place, the address or how to get it,
 * until their access to it ends (api#840).
 */
export class InvitationClosedError extends AppError {
  constructor(
    public readonly doorTeam:
      { name: string; photo: string | null; role: string }[] | undefined,
    public readonly where?: AddressView & { accountLink: AccountLink | null },
  ) {
    super(CLOSED_MESSAGE, 409, "INVITATION_CLOSED");
  }
}

export const hashToken = (token: string) =>
  crypto.createHash("sha256").update(token).digest("hex");

const newToken = () => crypto.randomBytes(32).toString("base64url");

export const firstName = (name: string | null | undefined) =>
  (name ?? "").trim().split(/\s+/)[0] || null;

const day = (at: Date) =>
  at.toLocaleDateString("en-PH", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
  });

/** A guest a link or an invitation can be delivered to. */
type Recipient = {
  id: string;
  userId: string | null;
  email: string | null;
  firstName: string;
  /** The guest's account, when they have one: its email carries the invite too. */
  user?: { email: string } | null;
};

type Occasion = {
  bookingId: string;
  eventName: string;
  hostFirstName: string | null;
  startAt: Date;
  city: string | null;
  placeName: string | null;
  /** At a private Place: its address is in the app, never in an email. */
  isPrivatePlace: boolean;
  photoUrl: string | null;
  hostPhotoUrl: string | null;
  category: string | null;
  now: Date;
};

type Photo = { images: { url: string }[] };
type LocatedVenue = {
  name: string;
  city: string | null;
  address: string | null;
} & Photo;

/** Where a booking is: its event's Place, else its venue line, else the event's venue. */
type Located = {
  event: {
    name: string;
    eventCategory: string;
    template: Photo | null;
    place: { name: string; city: string } | null;
    venueTransactions: { venue: LocatedVenue }[];
  } | null;
  venueTransactions: { venue: LocatedVenue }[];
};

/** The event's picture: its package's photo, else its venue's (as api#601). */
export function photoOf(booking: Located): string | null {
  return (
    booking.event?.template?.images[0]?.url ??
    booking.venueTransactions[0]?.venue.images[0]?.url ??
    booking.event?.venueTransactions[0]?.venue.images[0]?.url ??
    null
  );
}

/** A profile photo an inbox can load: a public https address, else none. */
export const publicImage = (url: string | null | undefined) =>
  url && /^https:\/\//i.test(url) ? url : null;

/**
 * `address` is a Venue's, which is a public listing. A private Place's is never
 * here: `isPrivate` says there is one, and only `toView` may ask for it, for a
 * signed-in viewer (api#840). Letters and emails can't be taken back, so they
 * never carry it.
 */
export function whereOf(booking: Located) {
  const place = booking.event?.place;
  if (place) {
    return {
      name: place.name,
      city: place.city,
      address: null,
      isPrivate: true,
    };
  }
  const venue =
    booking.venueTransactions[0]?.venue ??
    booking.event?.venueTransactions[0]?.venue;
  return venue
    ? {
        name: venue.name,
        city: venue.city,
        address: venue.address,
        isPrivate: false,
      }
    : { name: null, city: null, address: null, isPrivate: false };
}

/**
 * Why an invitation shows its address or not, so a page can say what to do:
 * - `visible`: it is in `address`;
 * - `accept`: the guest hasn't said yes;
 * - `sign_in`: they said yes; sign in with the account holding the invitation;
 * - `link_account`: signed in and said yes, but no account holds it yet.
 *   `accountLink` says whether this account can link it or has to ask;
 * - `unavailable`: cancelled, over, or there is no address.
 */
export type InvitationAddressStatus =
  "visible" | "accept" | "sign_in" | "link_account" | "unavailable";

const inviteKey = (attendeeId: string) => `guest_invitation:${attendeeId}:`;

/** How long the booker's email waits for the guest to settle on an answer. */
const ANSWER_EMAIL_SETTLE_MS = 2 * 60_000;

export default class InvitationSvc {
  /**
   * Invites every guest on a booking not invited yet. Only once the citizen
   * who booked has closed the list and the booking is confirmed (decided
   * 2026-12-04), so locking a booking still waiting for payment sends nothing
   * until the payment confirms it. Safe to call any number of times: a guest
   * is only ever invited once. Returns how many were invited now.
   */
  static async sendForBooking(bookingId: string): Promise<number> {
    const booking = await InvitationRepo.findForSending(bookingId);
    const now = new Date();
    if (
      !booking ||
      !booking.isGuestListLocked ||
      booking.status !== BookingStatus.confirmed ||
      booking.startAt <= now
    ) {
      return 0;
    }
    const occasion = this.occasionOf(booking, now);

    let sent = 0;
    for (const guest of booking.attendees) {
      // The citizen who booked may be on their own list; they need no invite.
      if (guest.userId && guest.userId === booking.userId) continue;
      // Invited by an email that already has an account: connect it, so the
      // invitation reaches them in the app as well as by email.
      const account =
        !guest.userId && guest.email
          ? await this.accountFor(guest.email, booking)
          : null;
      const recipient: Recipient = account
        ? { ...guest, userId: account.id, user: { email: account.email } }
        : guest;
      const token = newToken();
      const invited = await this.invite(recipient, token, occasion, (tx) =>
        InvitationRepo.claim(guest.id, hashToken(token), now, tx, account?.id),
      );
      if (invited) sent++;
    }
    if (sent > 0) await InvitationRepo.invalidate();
    return sent;
  }

  /** A new link for one guest; the old one stops working at once. */
  static async resend(attendeeId: string, userId: string) {
    const guest = await InvitationRepo.findById(attendeeId);
    if (!guest) throw notFound();
    const { booking } = guest;
    if (booking.userId !== userId) {
      // The guest knows the invitation exists; anyone else hears what a
      // missing one answers (api#899).
      throw guest.userId === userId
        ? new AppError("Unauthorized", 403)
        : notFound();
    }
    if (guest.inviteStatus === InviteStatus.cancelled || !guest.invitedAt) {
      throw new AppError(
        "This guest hasn't been sent an invitation yet.",
        409,
        "NOT_INVITED",
      );
    }
    if (booking.startAt <= new Date()) throw closed();

    const now = new Date();
    const token = newToken();
    // The old link's email, if still waiting, never goes out after this one.
    const replaced = await this.invite(
      guest,
      token,
      this.occasionOf(booking, now),
      async (tx) => {
        await EmailOutboxSvc.cancelPending(inviteKey(guest.id), "replaced", tx);
        await InvitationClaimRepo.clear(guest.id, tx);
        return InvitationRepo.replaceToken(guest.id, hashToken(token), now, tx);
      },
    );
    if (!replaced) throw notFound();
    await InvitationRepo.invalidate();
    return { invitedAt: now };
  }

  /**
   * What the invitation page shows, to whoever holds the link. The address of
   * a private Place only to the guest's own account, signed in (api#840).
   */
  static async view(token: string, userId?: string) {
    const guest = await this.findHeld(token);
    if (guest.booking.startAt <= new Date()) {
      throw await this.closedFor(guest, userId);
    }
    return this.toView(guest, await this.doorTeamOf(guest), userId);
  }

  /**
   * Answers by link: no sign-in needed, since the link is the invitation.
   *
   * Signed in, the link also claims the invitation when no account holds it
   * yet, if the account's verified email is the invited one. With any other
   * email a yes asks the citizen who booked, and links nothing until they
   * approve it (decided 2026-12-20): a forwarded link is no proof. Answering
   * again with the same answer is how the app claims an invitation answered
   * before the guest had an account. That works after the start too; a new
   * answer doesn't (api#840).
   */
  static async respondByToken(token: string, status: Answer, userId?: string) {
    const guest = await this.findHeld(token);
    if (guest.booking.startAt <= new Date()) {
      const linked = await this.linkLate(guest, status, userId);
      return this.toView(linked, await this.doorTeamOf(guest), userId);
    }
    const right = userId
      ? await InvitationClaimSvc.rightOf(guest, userId)
      : null;
    const link = right === "own_email" ? userId : undefined;
    const asks = right === "ask" ? userId : undefined;
    // Asking after a yes answers nothing new, so its time stays.
    if (!asks || !this.saidAlready(guest, status)) {
      await this.answer(guest, status, link);
    }
    if (asks && status === "accepted")
      await InvitationClaimSvc.ask(guest, asks);
    if (asks && status === "declined") {
      await InvitationClaimSvc.withdraw(guest, asks);
    }
    return this.toView(
      {
        ...guest,
        userId: link ?? guest.userId,
        inviteStatus: status,
        respondedAt: new Date(),
      },
      await this.doorTeamOf(guest),
      userId,
    );
  }

  private static saidAlready(guest: InvitationRow, status: Answer) {
    return !!guest.respondedAt && guest.inviteStatus === status;
  }

  /**
   * Links `userId` to a yes given before the event started, until the guest's
   * access to the address would end (api#840). It answers nothing: whoever
   * hadn't said yes, said no or was taken off gets the usual refusal. Linking
   * again is fine, so a tap repeated by a slow phone isn't an error. An account
   * with another email asks the booker instead, here too.
   */
  private static async linkLate(
    guest: InvitationRow,
    status: Answer,
    userId: string | undefined,
  ): Promise<InvitationRow> {
    if (
      !userId ||
      status !== "accepted" ||
      guest.inviteStatus !== InviteStatus.accepted
    ) {
      throw closed();
    }
    if (guest.userId === userId) return guest;
    const right = await InvitationClaimSvc.rightOf(guest, userId);
    if (right === "ask") {
      if (!(await InvitationClaimSvc.ask(guest, userId))) throw closed();
      return guest;
    }
    if (
      right !== "own_email" ||
      !(await InvitationRepo.linkAccepted(guest.id, userId, new Date()))
    ) {
      throw closed();
    }
    await InvitationRepo.invalidate();
    // Checked in before they had an account: their stamp was waiting for it.
    if (guest.checkedIn) await PassportSvc.stampGuests(guest.booking.id);
    await EventChatSvc.sync(guest.booking.id);
    return { ...guest, userId };
  }

  /** The letter, by link: whoever holds the link, until the booking starts. */
  static async letterByToken(token: string) {
    const guest = await this.findLive(token);
    return this.letterOf(guest, false);
  }

  /**
   * The letter, by guest id, signed in: only the invited guest and the
   * citizen who booked. Works after the event too, which is when it is
   * stamped. Anyone else gets "not found".
   */
  static async letterAsAccount(attendeeId: string, userId?: string) {
    if (!userId) throw new AppError("Sign in to open this letter.", 401);
    const guest = await InvitationRepo.findById(attendeeId);
    if (!guest || guest.inviteStatus === InviteStatus.cancelled) {
      throw notFound();
    }
    const isHost = guest.booking.userId === userId;
    if (!isHost) {
      const byEmail =
        !guest.userId && (await this.hasInvitedEmail(guest.email, userId));
      if (guest.userId !== userId && !byEmail) throw notFound();
    }
    return this.letterOf(guest, isHost);
  }

  private static async letterOf(guest: InvitationRow, isHost: boolean) {
    const extras = await findLetterExtras(guest.id);
    const where = whereOf(guest.booking);
    const stamp = extras?.stamp;
    const pdf = await renderLetter({
      eventName: guest.booking.event?.name ?? "an event",
      startAt: guest.booking.startAt,
      placeName: where.name,
      city: where.city,
      address:
        isHost || guest.inviteStatus === InviteStatus.accepted
          ? where.address
          : null,
      isPrivatePlace: where.isPrivate,
      hostName: guest.booking.user?.name ?? "A citizen",
      guestName: `${guest.firstName} ${extras?.lastName ?? ""}`.trim(),
      qrUrl: extras?.user?.personalCode
        ? `${FRONTEND_URL}/u/${extras.user.personalCode}`
        : null,
      stamp: stamp
        ? { placeName: stamp.locationName, date: stamp.eventDate }
        : null,
    });
    return { pdf, filename: "invitation-letter.pdf" };
  }

  /**
   * The account behind an invited email, verified or not (decided
   * 2026-12-04): an unverified account can't sign in until its owner enters
   * the code sent to that inbox, so nobody else sees the invitation. Never
   * the citizen who booked, or someone already on the booking.
   */
  private static async accountFor(
    email: string,
    booking: { id: string; userId: string },
  ) {
    const user = await InvitationRepo.findUserByEmail(email);
    if (!user || user.id === booking.userId) return null;
    if (await InvitationRepo.isOnBooking(booking.id, user.id)) return null;
    return user;
  }

  /**
   * The invited guest, found by id for a signed-in account: only the invited
   * account, or the account whose verified email was invited. An id is not a
   * secret, so anyone else gets "not found".
   */
  private static async findForAccount(attendeeId: string, userId?: string) {
    if (!userId) {
      throw new AppError("Sign in to see this invitation.", 401);
    }
    const guest = await InvitationRepo.findById(attendeeId);
    if (!guest || guest.inviteStatus === InviteStatus.cancelled) {
      throw notFound();
    }
    const byEmail =
      !guest.userId && (await this.hasInvitedEmail(guest.email, userId));
    if (guest.userId !== userId && !byEmail) throw notFound();
    return { guest, byEmail };
  }

  /**
   * What the invitation shows, to the signed-in guest, by guest id: the app
   * opens it from the "You're invited" notice, which holds no link. Always
   * the latest answer, wherever it was given. Reading doesn't claim it.
   */
  static async viewAsAccount(attendeeId: string, userId?: string) {
    const { guest } = await this.findForAccount(attendeeId, userId);
    if (guest.booking.startAt <= new Date()) {
      throw await this.closedFor(guest, userId);
    }
    const view = await this.toView(guest, await this.doorTeamOf(guest), userId);
    // The reader has an account: no sign-up hint.
    return { ...view, hasAccount: true, inviteEmail: null };
  }

  /**
   * Answers as a signed-in Citizen, by guest id: only the invited account, or
   * the account whose verified email was invited, which is then linked.
   */
  static async respondAsAccount(
    attendeeId: string,
    status: Answer,
    userId?: string,
  ) {
    if (!userId) {
      throw new AppError("Sign in to answer this invitation.", 401);
    }
    const { guest, byEmail } = await this.findForAccount(attendeeId, userId);
    if (guest.booking.startAt <= new Date()) {
      await this.linkLate(guest, status, userId);
      return {
        id: guest.id,
        inviteStatus: status,
        invitedAt: guest.invitedAt,
        respondedAt: guest.respondedAt,
      };
    }
    await this.answer(guest, status, byEmail ? userId : undefined);
    return {
      id: guest.id,
      inviteStatus: status,
      invitedAt: guest.invitedAt,
      respondedAt: new Date(),
    };
  }

  /**
   * Links the email-only invitations to a Citizen once that email is
   * verified as theirs. A guest who had already said yes has now finished
   * signing up, so the booker is told they're coming. Never fails the
   * caller: verifying an email must not break over an invitation.
   */
  static async linkVerifiedEmail(userId: string) {
    try {
      const user = await InvitationRepo.findUserEmail(userId);
      if (!user?.isEmailVerified || !user.email) return 0;
      const now = new Date();
      const { count, coming, linked } = await InvitationRepo.transaction(
        async (tx) => {
          const linked = await InvitationRepo.linkByEmail(
            userId,
            user.email,
            now,
            tx,
          );
          // Nobody is "coming" to an event they have already been to.
          const coming = (
            await InvitationRepo.findAccepted(
              linked.filter((g) => !g.checkedIn).map((g) => g.id),
              tx,
            )
          ).filter((g) => g.booking.startAt > now);
          const emails = coming.flatMap((g) =>
            this.bookerEmail(g, "accepted", now),
          );
          if (emails.length) await EmailOutboxSvc.enqueue(emails, tx);
          return { count: linked.length, coming, linked };
        },
      );
      if (count > 0) await InvitationRepo.invalidate();
      for (const g of linked.filter((g) => g.checkedIn)) {
        await PassportSvc.stampGuests(g.bookingId);
      }
      for (const guest of coming) this.tellBooker(guest, "accepted");
      for (const bookingId of new Set(linked.map((g) => g.bookingId))) {
        await EventChatSvc.sync(bookingId);
      }
      return count;
    } catch (e) {
      console.error(`Invitations for ${userId} were not linked`, e);
      return 0;
    }
  }

  private static async answer(
    guest: InvitationRow,
    status: Answer,
    linkUserId?: string,
  ) {
    const { booking } = guest;
    if (booking.startAt <= new Date()) throw closed();
    if (booking.status === BookingStatus.cancelled) {
      throw new AppError("This event was cancelled.", 409, "INVITATION_CLOSED");
    }
    const now = new Date();
    // The same answer again (claiming with the app) tells nobody anything.
    const changed = !this.saidAlready(guest, status);
    // The booker hears of a yes only from a guest with an account (decided
    // 2026-12-04): right away if they have one, else once they've signed up.
    // A no is told right away.
    const hasAccount = !!(guest.userId || linkUserId);
    const claimedYes =
      !changed && status === "accepted" && !!linkUserId && !guest.userId;
    const bookerHears =
      claimedYes || (changed && (status === "declined" || hasAccount));
    const answered = await InvitationRepo.transaction(async (tx) => {
      const ok = await InvitationRepo.answer(
        guest.id,
        status,
        now,
        linkUserId,
        tx,
      );
      if (ok) {
        // A newer answer replaces one still waiting to be sent, so the
        // booker gets one email with the last answer.
        if (bookerHears) {
          await EmailOutboxSvc.cancelPending(
            `invitation_answer:${guest.id}:`,
            "replaced by a newer answer",
            tx,
          );
        }
        const emails = [
          ...(bookerHears ? this.bookerEmail(guest, status, now) : []),
          ...(changed ? this.guestEmail(guest, status, linkUserId) : []),
        ];
        if (emails.length) await EmailOutboxSvc.enqueue(emails, tx);
      }
      return ok;
    });
    if (!answered) throw notFound();
    await InvitationRepo.invalidate();
    // Answered (by email, web or app): their "You're invited" notice no
    // longer needs action. Never fails the answer.
    const accountId = linkUserId ?? guest.userId;
    if (accountId) {
      InvitationRepo.markInvitationNoticeRead(accountId, guest.id).catch((e) =>
        console.error(`Invitation notice for ${guest.id} not marked read`, e),
      );
    }
    if (bookerHears) this.tellBooker(guest, status);
    await EventChatSvc.sync(booking.id);
  }

  /** The in-app notice of an answer. Never fails the caller. */
  private static tellBooker(guest: InvitationRow, status: Answer) {
    const { booking } = guest;
    // A decline changes nothing on the booking: no refund, same total.
    const name = guest.firstName || "A guest";
    InvitationRepo.withdrawUnreadAnswerNotices(booking.userId, guest.id)
      .catch((e) =>
        console.error(`Earlier notices for ${guest.id} not withdrawn`, e),
      )
      .then(() =>
        NotificationService.create({
          userId: booking.userId,
          type:
            status === "accepted"
              ? "BOOKING_INVITATION_ACCEPTED"
              : "BOOKING_INVITATION_DECLINED",
          title:
            status === "accepted"
              ? `${name} is coming`
              : `${name} can't make it`,
          message: `${name} ${status === "accepted" ? "accepted" : "declined"} your invitation to ${booking.event?.name ?? "your event"} on ${day(booking.startAt)}.`,
          metadata: { bookingId: booking.id, attendeeId: guest.id },
        }),
      )
      .catch((e) =>
        console.error(`Booker ${booking.userId} was not told of an answer`, e),
      );
  }

  /**
   * A guest found by a link that still works. A link works until the
   * booking's start as it is now, so a booking moved to another date keeps
   * its links until the new start.
   */
  private static async findLive(token: string) {
    const guest = await this.findHeld(token);
    if (guest.booking.startAt <= new Date()) throw closed();
    return guest;
  }

  /** The guest a link belongs to, whether or not their event has started. */
  private static async findHeld(token: string) {
    if (!token || token.length > 128) throw notFound();
    const guest = await InvitationRepo.findByTokenHash(hashToken(token));
    if (!guest || guest.inviteStatus === InviteStatus.cancelled) {
      throw notFound();
    }
    return guest;
  }

  /**
   * How a started invitation is refused: with the door team until it ends, and
   * with the address, or how to get it, for a guest who had said yes.
   */
  private static async closedFor(
    guest: InvitationRow,
    userId: string | undefined,
  ) {
    const { status, endAt, event } = guest.booking;
    const now = new Date();
    const on = status !== BookingStatus.cancelled && endAt > now;
    const keepsAddress =
      guest.inviteStatus === InviteStatus.accepted &&
      !!event?.place &&
      QUALIFYING.includes(status) &&
      event.eventStatus !== EventStatus.cancelled &&
      isParticipantWindowOpen(event.endAt, now);
    if (!on && !keepsAddress) return closed();
    return new InvitationClosedError(
      on ? await this.doorTeamOf(guest) : undefined,
      keepsAddress
        ? {
            ...(await this.addressFor(guest, userId)),
            accountLink: await InvitationClaimSvc.accountLink(guest, userId),
          }
        : undefined,
    );
  }

  /** The booker's email about an answer (api#570). */
  private static bookerEmail(
    guest: InvitationRow,
    status: Answer,
    now: Date,
  ): OutboxEmail[] {
    const { booking } = guest;
    if (!booking.user?.email) return [];
    return [
      {
        kind: "invitation_answer",
        to: booking.user.email,
        dedupeKey: `invitation_answer:${guest.id}:${status}:${now.toISOString()}`,
        // Waits a moment, so a guest who changes their mind straight away
        // replaces it instead of sending a second email.
        sendAfter: new Date(now.getTime() + ANSWER_EMAIL_SETTLE_MS),
        data: {
          bookerFirstName: firstName(booking.user.name),
          guestFirstName: guest.firstName || "A guest",
          eventName: booking.event?.name ?? "your event",
          startDate: booking.startAt.toISOString(),
          accepted: status === "accepted",
        },
      },
    ];
  }

  /**
   * A guest who accepted and has an email gets "You're going" with a Venue's
   * address, or where to find a private Place's, and how to get their pass,
   * once.
   */
  private static guestEmail(
    guest: InvitationRow,
    status: Answer,
    linkUserId?: string,
  ): OutboxEmail[] {
    const { booking } = guest;
    const eventName = booking.event?.name ?? "your event";
    const startDate = booking.startAt.toISOString();
    const emails: OutboxEmail[] = [];
    // The address on the list, else the guest's account's.
    const guestEmail = guest.email ?? guest.user?.email ?? null;
    if (status === "accepted" && guestEmail) {
      const where = whereOf(booking);
      emails.push({
        kind: "guest_going",
        to: guestEmail,
        dedupeKey: `guest_going:${guest.id}`,
        data: {
          guestFirstName: guest.firstName,
          hostFirstName: firstName(booking.user?.name),
          eventName,
          startDate,
          placeName: where.name,
          venueAddress: where.address,
          isPrivatePlace: where.isPrivate,
          photoUrl: publicImage(photoOf(booking)),
          category: booking.event?.eventCategory ?? null,
          // Claimed with this answer: no sign-up hint.
          inviteEmail:
            guest.userId || linkUserId ? null : maskEmail(guest.email),
          hasAccount: !!(guest.userId || linkUserId),
        },
      });
    }
    return emails;
  }

  private static occasionOf(
    booking: Located & {
      id: string;
      startAt: Date;
      user: { name: string; imgId: string | null } | null;
    },
    now: Date,
  ): Occasion {
    const where = whereOf(booking);
    return {
      bookingId: booking.id,
      eventName: booking.event?.name ?? "an event",
      hostFirstName: firstName(booking.user?.name),
      startAt: booking.startAt,
      city: where.city,
      placeName: where.name,
      isPrivatePlace: where.isPrivate,
      photoUrl: publicImage(photoOf(booking)),
      hostPhotoUrl: publicImage(booking.user?.imgId),
      category: booking.event?.eventCategory ?? null,
      now,
    };
  }

  /**
   * Gives a guest a new link: `write` stores it (a first invitation, or a
   * replacement), and an email-only guest's email is written to the outbox
   * in the same transaction (api#570), the only place the raw token goes. A
   * guest with an account is told in the app once it commits. Returns
   * whether `write` took.
   */
  private static async invite(
    guest: Recipient,
    token: string,
    o: Occasion,
    write: (tx: AppTransactionClient) => Promise<boolean>,
  ) {
    // Every guest gets the email: the address on the list, else their
    // account's. A guest with an account also gets the in-app notice.
    const to = guest.email ?? guest.user?.email ?? null;
    const hasAccount = guest.userId !== null;
    const done = await InvitationRepo.transaction(async (tx) => {
      if (!(await write(tx))) return false;
      if (to) {
        await EmailOutboxSvc.enqueue(
          [
            {
              kind: "guest_invitation",
              to,
              dedupeKey: `${inviteKey(guest.id)}${o.now.toISOString()}`,
              data: {
                guestFirstName: guest.firstName,
                hostFirstName: o.hostFirstName,
                eventName: o.eventName,
                startDate: o.startAt.toISOString(),
                city: o.city,
                placeName: o.placeName,
                isPrivatePlace: o.isPrivatePlace,
                photoUrl: o.photoUrl,
                hostPhotoUrl: o.hostPhotoUrl,
                category: o.category,
                link: `${FRONTEND_URL}/invite/${token}`,
                // No sign-up hint for someone already on FoxPassport.
                inviteEmail: hasAccount ? null : maskEmail(to),
                hasAccount,
              },
            },
          ],
          tx,
        );
      }
      return true;
    });
    if (done) this.notifyInApp(guest, o);
    return done;
  }

  /** The in-app notice for a guest with an account. Never fails the caller. */
  private static notifyInApp(guest: Recipient, o: Occasion) {
    if (!guest.userId) return;
    NotificationService.create({
      userId: guest.userId,
      type: "BOOKING_INVITATION",
      title: "You're invited",
      message: `${o.hostFirstName ?? "Someone"} invited you to ${o.eventName} on ${day(o.startAt)}.`,
      metadata: { bookingId: o.bookingId, attendeeId: guest.id },
    }).catch((e) =>
      console.error(`Guest ${guest.userId} was not told of an invitation`, e),
    );
  }

  /** Whether `userId`'s verified email is the one that was invited. */
  private static async hasInvitedEmail(email: string | null, userId?: string) {
    if (!email || !userId) return false;
    const user = await InvitationRepo.findUserEmail(userId);
    return (
      user?.isEmailVerified === true &&
      user.email.toLowerCase() === email.toLowerCase()
    );
  }

  /** Who runs the door, so the guest knows who may scan them (api#605). */
  private static async doorTeamOf(guest: InvitationRow) {
    const eventId = guest.booking.event?.id;
    if (!eventId) return [];
    const team = await AppointmentAccess.doorTeam(eventId);
    return team.map((m) => ({ ...m, photo: publicImage(m.photo) }));
  }

  /**
   * The address, and why it is or isn't there. A Venue's comes with the yes. A
   * private Place's also needs the guest's own account, signed in: holding the
   * link is enough to answer, not to learn where someone lives (api#840).
   */
  private static async addressFor(
    guest: InvitationRow,
    userId: string | undefined,
  ): Promise<AddressView> {
    const where = whereOf(guest.booking);
    const hidden = (addressStatus: InvitationAddressStatus) => ({
      address: null,
      addressStatus,
    });
    if (where.isPrivate && guest.booking.status === BookingStatus.cancelled) {
      return hidden("unavailable");
    }
    if (guest.inviteStatus !== InviteStatus.accepted) return hidden("accept");
    if (where.isPrivate) {
      if (!userId || (guest.userId && guest.userId !== userId)) {
        return hidden("sign_in");
      }
      if (!guest.userId) return hidden("link_account");
    }
    const address = where.isPrivate
      ? await PlaceAccessSvc.addressOf({ userId }, guest.booking.event!.id)
      : where.address;
    return address
      ? { address, addressStatus: "visible" }
      : hidden("unavailable");
  }

  /** Never other guests, contact details or the payment. */
  private static async toView(
    guest: InvitationRow,
    doorTeam: { name: string; photo: string | null; role: string }[],
    userId: string | undefined,
  ) {
    const { booking } = guest;
    const where = whereOf(booking);
    return {
      event: {
        name: booking.event?.name ?? null,
        startAt: booking.startAt,
        city: where.city,
        placeName: where.name,
        // The ticket's picture (design A2): the event's photo, else its
        // category's band on the page (app#456).
        photoUrl: publicImage(photoOf(booking)),
        category: booking.event?.eventCategory ?? null,
      },
      hostFirstName: firstName(booking.user?.name),
      hostPhotoUrl: publicImage(booking.user?.imgId),
      guestFirstName: guest.firstName,
      status: guest.inviteStatus,
      invitedAt: guest.invitedAt,
      respondedAt: guest.respondedAt,
      eventCancelled: booking.status === BookingStatus.cancelled,
      doorTeam,
      // Whether an account holds this invitation (its pass), and, while
      // none does, which email to sign up with, masked: "a***@company.com".
      hasAccount: guest.userId !== null,
      inviteEmail: guest.userId === null ? maskEmail(guest.email) : null,
      accountLink: await InvitationClaimSvc.accountLink(guest, userId),
      ...(await this.addressFor(guest, userId)),
    };
  }
}
