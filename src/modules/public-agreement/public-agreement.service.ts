import { PublicAgreementRole, PublicAgreementStatus } from "@prisma/client";
import { AppError, notFound } from "../../utils/errors";
import { bookingLink } from "../../utils/notification-links";
import {
  publicAgreementHours,
  publicAgreementReminderHours,
  publicEventsOn,
  publicPayHours,
} from "../../utils/public-events";
import NotificationSvc from "../notifications/user-notification.service";
import BookingRepo from "../booking/booking.repository";
import { tellGuestsCancelled } from "../booking/booking-guest-notice";
import PublicAgreementRepo, {
  ENDED_STATUSES,
  OPEN_STATUSES,
  type AgreementBooking,
  type AgreementRow,
  type Party,
} from "./public-agreement.repository";

const HOUR = 60 * 60 * 1000;

/** What the citizen opens to the public; a change asks everyone again. */
export type ListingTerms = {
  name: string;
  description: string;
  openSpots: number;
};

export type CounterTerms = { openSpots?: number; notes?: string };

const firstName = (name: string | null | undefined) =>
  (name ?? "").trim().split(/\s+/)[0] || "Someone";

const day = (d: Date) =>
  d.toLocaleDateString("en-PH", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
  });

const moment = (d: Date) =>
  d.toLocaleString("en-PH", {
    timeZone: "Asia/Manila",
    dateStyle: "medium",
    timeStyle: "short",
  });

const answered = () =>
  new AppError("This request was already answered.", 409, "ALREADY_ANSWERED");

/**
 * A public event brings strangers to someone's venue, so the venue owner, and
 * for a package the Event Foxer, agree before it is listed (api#578), and the
 * citizen pays only after that. Private events keep today's flow, and an event
 * at a Place nobody else owns needs no agreement.
 *
 * Each party answers by a deadline (agree, decline with a reason, or propose
 * changed terms the citizen accepts); no answer is a decline. A decline makes
 * the event private. The citizen then has the time to pay to book it as a
 * private event or ask again; after that the unpaid booking is cancelled
 * (nothing was charged), and until then the payment sweep leaves it alone.
 */
export default class PublicAgreementSvc {
  /**
   * After the citizen saved who can come (BookingVisibilitySvc.set): a new or
   * changed public listing asks everyone (again); going private drops what
   * was still waiting.
   */
  static async onListingSaved(
    bookingId: string,
    before: ListingTerms | null,
    after: ListingTerms | null,
  ) {
    if (!publicEventsOn()) return;
    if (!after) {
      await PublicAgreementRepo.dropOpen(bookingId);
      return;
    }
    if (
      before &&
      before.name === after.name &&
      before.description === after.description &&
      before.openSpots === after.openSpots
    ) {
      return;
    }
    await this.request(bookingId);
  }

  /** Asks every party, or lists it at once when nobody else has to agree. */
  static async request(bookingId: string) {
    const booking = await PublicAgreementRepo.findBooking(bookingId);
    if (!booking?.publicListing) return;
    const now = new Date();
    const parties = this.partiesOf(booking);
    if (parties.length === 0) {
      await PublicAgreementRepo.agreeNow(
        bookingId,
        now,
        this.payBy(booking, now),
      );
      return;
    }
    const deadline = new Date(now.getTime() + publicAgreementHours() * HOUR);
    await PublicAgreementRepo.request(bookingId, parties, deadline);
    const listing = booking.publicListing;
    await Promise.all(
      parties.map(({ partyId }) =>
        this.tell(partyId, {
          type: "PUBLIC_EVENT_AGREEMENT_REQUESTED",
          title: "Request to make an event public",
          message: `${firstName(booking.user.name)} wants to open ${booking.event.name} on ${day(booking.startAt)}${this.at(booking)} to the public, with ${listing.openSpots} open spots. Please answer by ${moment(deadline)}.`,
          metadata: { bookingId },
        }),
      ),
    );
  }

  /**
   * Who must agree: the owner of each venue the event is held at, and the
   * Event Foxer whose package it is, never the citizen themselves. A Place
   * has no owner to ask.
   */
  static partiesOf(booking: AgreementBooking): Party[] {
    const parties = new Map<string, PublicAgreementRole>();
    const lines = booking.venueTransactions.length
      ? booking.venueTransactions
      : booking.event.venueTransactions;
    for (const { venue } of lines) {
      parties.set(venue.mayorId, PublicAgreementRole.venue_owner);
    }
    const foxer = booking.event.template?.ownerId;
    if (foxer && !parties.has(foxer)) {
      parties.set(foxer, PublicAgreementRole.event_foxer);
    }
    parties.delete(booking.userId);
    return [...parties].map(([partyId, role]) => ({ partyId, role }));
  }

  // ── The party's side ──────────────────────────────────────────────────

  /** Requests waiting for this person's answer. */
  static async mine(userId: string) {
    if (!publicEventsOn()) return [];
    const rows = await PublicAgreementRepo.listForParty(userId);
    const items = await Promise.all(
      rows.map(async ({ id, bookingId }) => {
        const booking = await PublicAgreementRepo.findBooking(bookingId);
        const row = booking?.publicAgreements.find((a) => a.id === id);
        if (!booking?.publicListing || !row) return null;
        return {
          id,
          bookingId,
          role: row.role,
          status: row.status,
          deadlineAt: row.deadlineAt,
          citizenFirstName: firstName(booking.user.name),
          eventName: booking.event.name,
          startAt: booking.startAt,
          guestCount: booking.guestCount,
          venueName: this.venueName(booking),
          listing: {
            name: booking.publicListing.name,
            description: booking.publicListing.description,
            openSpots: booking.publicListing.openSpots,
            notes: booking.publicListing.notes,
          },
        };
      }),
    );
    return items.filter((i) => i !== null);
  }

  static async agree(id: string, userId: string) {
    const outcome = await this.answer(id, userId, async (tx, booking, row) => {
      await PublicAgreementRepo.setAnswer(tx, row.id, {
        status: PublicAgreementStatus.agreed,
        answeredAt: new Date(),
      });
      return this.settleIfAll(tx, booking, row.id);
    });
    if (outcome.agreed) await this.tellAgreed(outcome.booking, outcome.payBy);
    return { status: PublicAgreementStatus.agreed };
  }

  static async decline(id: string, userId: string, reason: string | null) {
    const { booking, row } = await this.answer(
      id,
      userId,
      async (tx, booking, row) => {
        const now = new Date();
        await PublicAgreementRepo.setAnswer(tx, row.id, {
          status: PublicAgreementStatus.declined,
          reason,
          answeredAt: now,
        });
        // One no ends it: nobody else still has to answer (a package's
        // other party), or later counts as not answering.
        await PublicAgreementRepo.dropOpen(booking.id, tx);
        await PublicAgreementRepo.deleteListing(tx, booking.id);
        return { agreed: false, payBy: null };
      },
    );
    await this.tell(booking.userId, {
      type: "PUBLIC_EVENT_AGREEMENT_DECLINED",
      title: "Your event stays private",
      message: `${firstName(row.party.name)} declined making ${booking.event.name} public${reason ? `: ${reason}` : "."} ${this.whatNow(booking, new Date())}`,
      metadata: { link: bookingLink(booking.id), bookingId: booking.id },
    });
    return { status: PublicAgreementStatus.declined };
  }

  /** Changed terms: fewer open spots, house rules, or both. */
  static async counter(id: string, userId: string, terms: CounterTerms) {
    const { booking, row } = await this.answer(
      id,
      userId,
      async (tx, booking, row) => {
        const room = booking.guestCount - booking._count.attendees;
        if (terms.openSpots !== undefined && terms.openSpots > room) {
          throw new AppError(
            `At most ${room} spots can be open on this booking.`,
            409,
            "TOO_MANY_OPEN_SPOTS",
          );
        }
        await PublicAgreementRepo.setAnswer(tx, row.id, {
          status: PublicAgreementStatus.countered,
          proposedOpenSpots: terms.openSpots ?? null,
          proposedNotes: terms.notes ?? null,
          answeredAt: new Date(),
          // The citizen's time to accept.
          deadlineAt: new Date(Date.now() + publicAgreementHours() * HOUR),
        });
        return { agreed: false, payBy: null };
      },
    );
    await this.tell(booking.userId, {
      type: "PUBLIC_EVENT_AGREEMENT_COUNTERED",
      title: "Changes proposed for your public event",
      message: `${firstName(row.party.name)} proposes changes before ${booking.event.name} goes public. Open your booking to accept them or keep it private.`,
      metadata: { link: bookingLink(booking.id), bookingId: booking.id },
    });
    return { status: PublicAgreementStatus.countered };
  }

  // ── The citizen's side ────────────────────────────────────────────────

  /** Where the agreement stands, for the citizen who booked. */
  static async forBooking(bookingId: string, userId: string) {
    if (!publicEventsOn()) throw notFound("Booking");
    const booking = await PublicAgreementRepo.findBooking(bookingId);
    if (!booking || booking.userId !== userId) throw notFound("Booking");
    return this.toView(booking);
  }

  /**
   * Accepts the terms a party proposed: the listing takes them, that party
   * agrees, and everyone who had agreed is asked again.
   */
  static async acceptTerms(bookingId: string, userId: string) {
    if (!publicEventsOn()) throw notFound("Booking");
    const now = new Date();
    const deadline = new Date(now.getTime() + publicAgreementHours() * HOUR);
    const result = await PublicAgreementRepo.locked(
      bookingId,
      async (tx, booking) => {
        if (booking.userId !== userId) throw notFound("Booking");
        const row = booking.publicAgreements.find(
          (a) => a.status === PublicAgreementStatus.countered,
        );
        if (!row || !booking.publicListing) {
          throw new AppError(
            "There are no changed terms to accept.",
            409,
            "NOTHING_TO_ACCEPT",
          );
        }
        if (row.deadlineAt <= now) {
          throw new AppError(
            "The time to accept these terms is over.",
            409,
            "EXPIRED",
          );
        }
        const room = booking.guestCount - booking._count.attendees;
        if (row.proposedOpenSpots !== null && row.proposedOpenSpots > room) {
          throw new AppError(
            `Your guest list leaves room for ${room} open spots. Remove someone first.`,
            409,
            "TOO_MANY_OPEN_SPOTS",
          );
        }
        await PublicAgreementRepo.updateListing(tx, bookingId, {
          ...(row.proposedOpenSpots !== null && {
            openSpots: row.proposedOpenSpots,
          }),
          ...(row.proposedNotes !== null && { notes: row.proposedNotes }),
        });
        await PublicAgreementRepo.setAnswer(tx, row.id, {
          status: PublicAgreementStatus.agreed,
        });
        const reasked = await PublicAgreementRepo.reaskAgreed(
          tx,
          bookingId,
          row.id,
          deadline,
        );
        const settled = await this.settleIfAll(tx, booking, row.id);
        return { booking, reasked, ...settled };
      },
    );
    await Promise.all(
      result.reasked.map(({ partyId }) =>
        this.tell(partyId, {
          type: "PUBLIC_EVENT_AGREEMENT_REQUESTED",
          title: "The terms of a public event changed",
          message: `The terms for ${result.booking.event.name} on ${day(result.booking.startAt)} changed. Please answer again by ${moment(deadline)}.`,
          metadata: { bookingId },
        }),
      ),
    );
    if (result.agreed) await this.tellAgreed(result.booking, result.payBy);
    return this.forBooking(bookingId, userId);
  }

  // ── Deadlines ─────────────────────────────────────────────────────────

  /**
   * Every few minutes (public-agreement-sweep job): an answer or terms past
   * their deadline count as a decline; a party not answering after the
   * reminder time is reminded once; an unpaid booking past its time to pay
   * lapses.
   */
  static async sweep(now = new Date()) {
    const summary = { expired: 0, reminded: 0, lapsed: 0, undecided: 0 };
    for (const { id, bookingId } of await PublicAgreementRepo.overdue(now)) {
      try {
        const expired = await PublicAgreementRepo.locked(
          bookingId,
          async (tx, booking) => {
            const row = booking.publicAgreements.find((a) => a.id === id);
            if (!row || !OPEN_STATUSES.includes(row.status)) return null;
            if (row.deadlineAt >= now) return null;
            await PublicAgreementRepo.setAnswer(tx, id, {
              status: PublicAgreementStatus.expired,
              answeredAt: now,
            });
            await PublicAgreementRepo.deleteListing(tx, bookingId);
            return { booking, row };
          },
        );
        if (!expired) continue;
        summary.expired++;
        const { booking, row } = expired;
        await this.tell(booking.userId, {
          type: "PUBLIC_EVENT_AGREEMENT_EXPIRED",
          title: "Your event stays private",
          message:
            row.status === PublicAgreementStatus.countered
              ? `The changed terms for ${booking.event.name} weren't accepted in time. ${this.whatNow(booking, now)}`
              : `${firstName(row.party.name)} didn't answer in time, so ${booking.event.name} stays private. ${this.whatNow(booking, now)}`,
          metadata: { link: bookingLink(booking.id), bookingId: booking.id },
        });
      } catch (e) {
        console.error("Public agreement expiry failed", id, e);
      }
    }

    const answerMs = publicAgreementHours() * HOUR;
    const remindMs = publicAgreementReminderHours() * HOUR;
    for (const row of await PublicAgreementRepo.toRemind(
      now,
      remindMs,
      answerMs,
    )) {
      if (!(await PublicAgreementRepo.markReminded(row.id, now))) continue;
      summary.reminded++;
      const booking = await PublicAgreementRepo.findBooking(row.bookingId);
      if (!booking) continue;
      await this.tell(row.partyId, {
        type: "PUBLIC_EVENT_AGREEMENT_REMINDER",
        title: "A request is waiting for your answer",
        message: `${firstName(booking.user.name)} is waiting for your answer about making ${booking.event.name} public. Please answer by ${moment(row.deadlineAt)}, or it counts as a no.`,
        metadata: { bookingId: row.bookingId },
      });
    }

    for (const booking of await PublicAgreementRepo.payOverdue(now)) {
      try {
        if (!(await BookingRepo.cancelUnpaid(booking.id))) continue;
        summary.lapsed++;
        await this.tell(booking.userId, {
          type: "PUBLIC_EVENT_PAY_LAPSED",
          title: "Your booking was cancelled",
          message: `The time to pay for ${booking.event.name} ran out, so the booking was cancelled. Nothing was charged.`,
          metadata: { link: bookingLink(booking.id), bookingId: booking.id },
        });
        await tellGuestsCancelled(
          booking.id,
          booking.event.name,
          booking.startAt,
        );
      } catch (e) {
        console.error("Public event pay lapse failed", booking.id, e);
      }
    }

    // A request that ended (no, or no answer) leaves the citizen the time to
    // pay to book as private or ask again; after that the booking goes.
    const endedBy = new Date(now.getTime() - publicPayHours() * HOUR);
    for (const booking of await PublicAgreementRepo.decideOverdue(endedBy)) {
      try {
        if (!(await BookingRepo.cancelUnpaid(booking.id))) continue;
        summary.undecided++;
        await this.tell(booking.userId, {
          type: "PUBLIC_EVENT_DECIDE_LAPSED",
          title: "Your booking was cancelled",
          message: `You didn't book ${booking.event.name} as a private event or ask again in time, so the booking was cancelled. Nothing was charged.`,
          metadata: { link: bookingLink(booking.id), bookingId: booking.id },
        });
        await tellGuestsCancelled(
          booking.id,
          booking.event.name,
          booking.startAt,
        );
      } catch (e) {
        console.error("Public event decide lapse failed", booking.id, e);
      }
    }
    return summary;
  }

  // ── Shared ────────────────────────────────────────────────────────────

  /**
   * A party's answer, under the booking's row lock: only their own request,
   * once, while the event is still waiting and before the deadline.
   */
  private static async answer(
    id: string,
    userId: string,
    change: (
      tx: Parameters<Parameters<typeof PublicAgreementRepo.locked>[1]>[0],
      booking: AgreementBooking,
      row: AgreementRow,
    ) => Promise<{ agreed: boolean; payBy: Date | null }>,
  ) {
    if (!publicEventsOn()) throw notFound("Request");
    const found = await PublicAgreementRepo.findAgreement(id);
    if (!found || found.partyId !== userId) throw notFound("Request");
    return PublicAgreementRepo.locked(found.bookingId, async (tx, booking) => {
      const row = booking.publicAgreements.find((a) => a.id === id);
      if (!row || row.status !== PublicAgreementStatus.pending) {
        throw answered();
      }
      if (!booking.publicListing) throw answered();
      if (row.deadlineAt <= new Date()) {
        throw new AppError(
          "The time to answer this request is over.",
          409,
          "EXPIRED",
        );
      }
      const settled = await change(tx, booking, row);
      return { booking, row, ...settled };
    });
  }

  /** Everyone else agreed too: listed, with the time to pay if unpaid. */
  private static async settleIfAll(
    tx: Parameters<Parameters<typeof PublicAgreementRepo.locked>[1]>[0],
    booking: AgreementBooking,
    justAgreedId: string,
  ) {
    const others = booking.publicAgreements.filter(
      (a) => a.id !== justAgreedId,
    );
    // Rows read before this change; anyone re-asked in it is pending now.
    const reread = await tx.publicEventAgreement.findMany({
      where: { bookingId: booking.id, id: { in: others.map((a) => a.id) } },
      select: { status: true },
    });
    if (reread.some((a) => a.status !== PublicAgreementStatus.agreed)) {
      return { agreed: false, payBy: null };
    }
    const now = new Date();
    const payBy = this.payBy(booking, now);
    await PublicAgreementRepo.markAgreed(tx, booking.id, now, payBy);
    return { agreed: true, payBy };
  }

  /**
   * What the citizen can do once a request ended at `endedAt`: an unpaid
   * booking has until [decideBy] to be booked as private or asked again.
   */
  private static whatNow(booking: AgreementBooking, endedAt: Date) {
    if (booking.status !== "pending") {
      return "Your booking stays, as a private event.";
    }
    return `Book it as a private event and pay, or ask again, by ${moment(this.decideBy(endedAt))}, or the booking is cancelled. Nothing has been charged.`;
  }

  private static decideBy(endedAt: Date) {
    return new Date(endedAt.getTime() + publicPayHours() * HOUR);
  }

  private static payBy(booking: AgreementBooking, now: Date) {
    return booking.status === "pending"
      ? new Date(now.getTime() + publicPayHours() * HOUR)
      : null;
  }

  private static async tellAgreed(
    booking: AgreementBooking,
    payBy: Date | null,
  ) {
    await this.tell(booking.userId, {
      type: "PUBLIC_EVENT_AGREED",
      title: payBy
        ? "Everyone agreed: you can pay now"
        : "Your event is public",
      message: payBy
        ? `Everyone agreed to make ${booking.event.name} public. Pay by ${moment(payBy)} to keep your booking; after that it is cancelled.`
        : `Everyone agreed: ${booking.event.name} is now listed for people to join.`,
      metadata: { link: bookingLink(booking.id), bookingId: booking.id },
    });
  }

  private static venueName(booking: AgreementBooking) {
    const lines = booking.venueTransactions.length
      ? booking.venueTransactions
      : booking.event.venueTransactions;
    return lines[0]?.venue.name ?? null;
  }

  private static at(booking: AgreementBooking) {
    const venue = this.venueName(booking);
    return venue ? ` at ${venue}` : "";
  }

  private static toView(booking: AgreementBooking) {
    const listing = booking.publicListing;
    const rows = booking.publicAgreements;
    const ended = rows.find(
      (a) =>
        a.status === PublicAgreementStatus.declined ||
        a.status === PublicAgreementStatus.expired,
    );
    let status:
      "none" | "waiting" | "countered" | "agreed" | "declined" | "expired";
    if (listing?.agreedAt) status = "agreed";
    else if (listing && rows.some((a) => a.status === "countered"))
      status = "countered";
    else if (listing) status = "waiting";
    else if (ended) status = ended.status as "declined" | "expired";
    else status = "none";
    // Ended and unpaid: until when it can be booked as private or asked
    // again, from the last answer (or deadline) that ended it.
    const endedAt =
      status === "declined" || status === "expired"
        ? rows
            .filter((a) => ENDED_STATUSES.includes(a.status))
            .map((a) => (a.answeredAt ?? a.deadlineAt).getTime())
            .reduce((a, b) => Math.max(a, b), 0)
        : 0;
    return {
      status,
      agreedAt: listing?.agreedAt ?? null,
      payBy: listing?.payBy ?? null,
      decideBy:
        endedAt && booking.status === "pending"
          ? this.decideBy(new Date(endedAt))
          : null,
      parties: rows.map((a) => ({
        id: a.id,
        role: a.role,
        firstName: firstName(a.party.name),
        status: a.status,
        proposedOpenSpots: a.proposedOpenSpots,
        proposedNotes: a.proposedNotes,
        reason: a.reason,
        deadlineAt: a.deadlineAt,
      })),
    };
  }

  private static async tell(
    userId: string,
    note: {
      type: string;
      title: string;
      message: string;
      metadata: Record<string, unknown>;
    },
  ) {
    try {
      await NotificationSvc.create({ userId, ...note });
    } catch (e) {
      console.error("Public agreement notification failed", note.type, e);
    }
  }
}
