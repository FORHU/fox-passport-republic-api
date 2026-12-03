import crypto from "crypto";
import { AppError, notFound } from "../../utils/errors";
import { publicEventsOn } from "../../utils/public-events";
import BlockRepo from "../block/block.repository";
import PublicEventRepo, {
  LISTED_STATUSES,
  type JoinCheckRow,
  type PublicEventRow,
} from "./public-event.repository";

export const MAX_PAGE_SIZE = 50;

const closed = () =>
  new AppError("This event can no longer be joined.", 409, "EVENT_CLOSED");

/**
 * The free public events citizens can find and join (api#566). A citizen who
 * booked marks their event public with open spots (api#547); joining takes
 * one of those spots and puts the joiner on the guest list with their own
 * ticket, so the guest list plus open spots never pass the booked guests.
 *
 * Off unless `PUBLIC_EVENTS=true`: the list is empty and nothing can be read
 * or joined.
 *
 * A citizen and the host who blocked each other, either way, don't see each
 * other's events (api#592): not listed, not found, and not joinable, without
 * saying why.
 */
export default class PublicEventSvc {
  static async list(page: number, limit: number, userId: string) {
    const take = Math.min(Math.max(1, limit), MAX_PAGE_SIZE);
    const current = Math.max(1, page);
    if (!publicEventsOn()) {
      return { items: [], page: current, limit: take, total: 0 };
    }
    const { rows, total } = await PublicEventRepo.list(
      new Date(),
      (current - 1) * take,
      take,
      await BlockRepo.getBlockedEitherWayIds(userId),
    );
    return {
      items: rows.map((row) => this.toListing(row)),
      page: current,
      limit: take,
      total,
    };
  }

  /**
   * One event; the full address and the ticket only for someone who joined.
   * An event that isn't listed (unpaid, started, cancelled) is read only by
   * the people who joined it, as api#547 keeps it from everyone else.
   */
  static async get(bookingId: string, userId: string) {
    const row = await this.findPublic(bookingId);
    const joined = await PublicEventRepo.findJoined(bookingId, userId);
    if (!joined && !this.isListed(row)) throw notFound("Event");
    // Someone who joined before a block still sees their ticket.
    if (!joined && (await BlockRepo.isBlockedEitherWay(userId, row.userId))) {
      throw notFound("Event");
    }
    return this.toDetail(row, joined?.ticketCode ?? null);
  }

  static async join(bookingId: string, userId: string) {
    const found = await this.findPublic(bookingId);
    if (await BlockRepo.isBlockedEitherWay(userId, found.userId)) {
      throw notFound("Event");
    }
    const user = await PublicEventRepo.findUser(userId);
    if (!user) throw notFound("User");
    const [firstName, ...rest] = (user.name ?? "").trim().split(/\s+/);
    const email = user.email.toLowerCase();

    const { ticketCode } = await PublicEventRepo.join(
      bookingId,
      {
        userId,
        firstName: firstName || "Guest",
        lastName: rest.join(" "),
        // No email: the citizen who booked sees their whole guest list.
        email: null,
        inviteStatus: "accepted",
        isDraft: false,
        ticketCode: `TKT-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
        joinedAt: new Date(),
      },
      (booking) => {
        this.assertOpen(booking);
        if (booking.userId === userId) {
          throw new AppError("This is your own event.", 409, "OWN_EVENT");
        }
        // Already a guest: joined before, or invited by account or email.
        if (
          booking.attendees.some(
            (a) => a.userId === userId || a.email?.toLowerCase() === email,
          )
        ) {
          throw new AppError(
            "You're already on this event's guest list.",
            409,
            "ALREADY_JOINED",
          );
        }
        if (booking.publicListing!.openSpots < 1) {
          throw new AppError("This event is full.", 409, "EVENT_FULL");
        }
      },
    );
    return this.toDetail(await this.findPublic(bookingId), ticketCode);
  }

  static async leave(bookingId: string, userId: string) {
    if (!publicEventsOn()) throw notFound("Event");
    await PublicEventRepo.leave(bookingId, userId, (booking, joined) => {
      if (!joined) throw notFound("Your place on this event");
      if (booking.startAt <= new Date()) throw closed();
    });
  }

  /** Public and switched on; otherwise "not found", as for any other id. */
  private static async findPublic(bookingId: string) {
    if (!publicEventsOn()) throw notFound("Event");
    const row = await PublicEventRepo.find(bookingId);
    if (!row) throw notFound("Event");
    return row;
  }

  /** Paid, not started and not cancelled: what the list shows. */
  private static isListed(row: PublicEventRow) {
    return (
      LISTED_STATUSES.includes(row.status) &&
      row.startAt > new Date() &&
      row.event.eventStatus !== "cancelled"
    );
  }

  /** Still public and listed. */
  private static assertOpen(booking: JoinCheckRow) {
    if (!booking.publicListing) throw notFound("Event");
    if (!this.isListed(booking)) throw closed();
  }

  private static where(row: PublicEventRow) {
    const place = row.event.place;
    if (place) {
      return { name: place.name, city: place.city, address: place.addressLine };
    }
    const venue =
      row.venueTransactions[0]?.venue ?? row.event.venueTransactions[0]?.venue;
    return venue
      ? { name: venue.name, city: venue.city, address: venue.address }
      : { name: null, city: null, address: null };
  }

  /** What anyone may see: never guests, emails, payment or the address. */
  private static toListing(row: PublicEventRow) {
    const where = this.where(row);
    return {
      id: row.id,
      name: row.publicListing!.name,
      description: row.publicListing!.description,
      startAt: row.startAt,
      endAt: row.endAt,
      placeName: where.name,
      city: where.city,
      spotsLeft: row.publicListing!.openSpots,
      hostFirstName: (row.user.name ?? "").trim().split(/\s+/)[0] || null,
    };
  }

  private static toDetail(row: PublicEventRow, ticketCode: string | null) {
    const joined = ticketCode !== null;
    return {
      ...this.toListing(row),
      joined,
      ticketCode,
      address: joined ? this.where(row).address : null,
    };
  }
}
