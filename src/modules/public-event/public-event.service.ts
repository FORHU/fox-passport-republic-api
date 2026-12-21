import { AppError, notFound } from "../../utils/errors";
import { publicEventsOn } from "../../utils/public-events";
import { bookingLink } from "../../utils/notification-links";
import BlockRepo from "../block/block.repository";
import EventChatSvc from "../event-chat/event-chat.service";
import NotificationSvc from "../notifications/user-notification.service";
import PlaceAccessSvc from "../place/place-access.service";
import PublicEventRepo, {
  type ListFilters,
  LISTED_STATUSES,
  type JoinCheckRow,
  type JoinedPlace,
  type PublicEventRow,
} from "./public-event.repository";

/** This citizen's place, as the detail reads it. */
type Place = {
  ticketCode: string | null;
  askedToStayAt: Date | null;
  staysAfterPrivate: boolean | null;
};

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
  static async list(
    page: number,
    limit: number,
    userId: string,
    filters: ListFilters = {},
  ) {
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
      filters,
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
   * An event that isn't listed (unpaid, started, cancelled) or turned private
   * is read only by the people who joined it, as api#547 keeps it from
   * everyone else.
   */
  static async get(bookingId: string, userId: string) {
    const row = await this.findBooking(bookingId);
    const joined = await PublicEventRepo.findJoined(bookingId, userId);
    if (!joined && (!row.publicListing?.agreedAt || !this.isListed(row))) {
      throw notFound("Event");
    }
    // Someone who joined before a block still sees their ticket.
    if (!joined && (await BlockRepo.isBlockedEitherWay(userId, row.userId))) {
      throw notFound("Event");
    }
    return this.toDetail(row, joined, userId);
  }

  static async join(bookingId: string, userId: string) {
    const found = await this.findBooking(bookingId);
    if (!found.publicListing) throw notFound("Event");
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
    await EventChatSvc.sync(bookingId);
    return this.toDetail(
      await this.findBooking(bookingId),
      { ticketCode, askedToStayAt: null, staysAfterPrivate: null },
      userId,
    );
  }

  static async leave(bookingId: string, userId: string) {
    if (!publicEventsOn()) throw notFound("Event");
    await PublicEventRepo.leave(bookingId, userId, (booking, place) => {
      this.assertCanAnswer(booking, place);
    });
    await EventChatSvc.sync(bookingId);
  }

  /**
   * The answer of someone who joined, after the event turned private
   * (api#577): stay keeps their place; leave gives it up, as leaving does.
   * Only for someone who was asked, until the event starts.
   */
  static async answer(bookingId: string, userId: string, stay: boolean) {
    if (!publicEventsOn()) throw notFound("Event");
    const check = (booking: JoinCheckRow, place: JoinedPlace | null) => {
      this.assertCanAnswer(booking, place);
      if (!place!.askedToStayAt) {
        throw new AppError(
          "There's nothing to answer for this event.",
          409,
          "NOT_ASKED",
        );
      }
    };
    if (stay) await PublicEventRepo.stay(bookingId, userId, check);
    else await PublicEventRepo.leave(bookingId, userId, check);
    await EventChatSvc.sync(bookingId);
    return { stays: stay };
  }

  /**
   * After the citizen who booked turned the event private (api#577): asks
   * everyone who joined, and hasn't been asked before, whether they still go.
   * No answer keeps their place. Never fails the change of visibility.
   */
  static async turnedPrivate(bookingId: string) {
    try {
      const asked = await PublicEventRepo.askToStay(bookingId, new Date());
      if (asked.length === 0) return;
      const row = await PublicEventRepo.find(bookingId);
      if (!row) return;
      const name = row.event.name;
      const date = row.startAt.toLocaleDateString("en-PH", {
        timeZone: "Asia/Manila",
        dateStyle: "medium",
      });
      await Promise.all(
        asked.map((userId) =>
          NotificationSvc.create({
            userId,
            type: "PUBLIC_EVENT_TURNED_PRIVATE",
            title: "An event you joined is now private",
            message: `${name} on ${date} is now private. Are you still going? Open it to answer. If you don't answer, you keep your place.`,
            metadata: {
              link: bookingLink(bookingId),
              bookingId,
              startAt: row.startAt.toISOString(),
            },
          }),
        ),
      );
    } catch (e) {
      console.error("Couldn't ask the people who joined to stay:", e);
    }
  }

  /** Switched on and there; otherwise "not found", as for any other id. */
  private static async findBooking(bookingId: string) {
    if (!publicEventsOn()) throw notFound("Event");
    const row = await PublicEventRepo.find(bookingId);
    if (!row) throw notFound("Event");
    return row;
  }

  /** Joined, and the event hasn't started. */
  private static assertCanAnswer(
    booking: JoinCheckRow,
    place: JoinedPlace | null,
  ) {
    if (!place) throw notFound("Your place on this event");
    if (booking.startAt <= new Date()) throw closed();
  }

  /**
   * Paid, not started, not cancelled, guest list open: what the list shows.
   */
  private static isListed(row: PublicEventRow) {
    return (
      LISTED_STATUSES.includes(row.status) &&
      row.startAt > new Date() &&
      row.event.eventStatus !== "cancelled" &&
      !row.isGuestListLocked
    );
  }

  /** Still public and listed. */
  private static assertOpen(booking: JoinCheckRow) {
    // Listed only once the owner agreed (api#578).
    if (!booking.publicListing?.agreedAt) throw notFound("Event");
    if (booking.isGuestListLocked) {
      throw new AppError(
        "The host closed this event's guest list.",
        409,
        "GUEST_LIST_CLOSED",
      );
    }
    if (!this.isListed(booking)) throw closed();
  }

  /** `address` is a Venue's; a private Place's is asked for in `toDetail`. */
  private static where(row: PublicEventRow) {
    const place = row.event.place;
    if (place) {
      return { name: place.name, city: place.city, address: null };
    }
    const venue =
      row.venueTransactions[0]?.venue ?? row.event.venueTransactions[0]?.venue;
    return venue
      ? { name: venue.name, city: venue.city, address: venue.address }
      : { name: null, city: null, address: null };
  }

  /**
   * What anyone may see: never guests, emails, payment or the address. An
   * event that turned private (read only by people who joined) keeps its
   * event's own name.
   */
  private static toListing(row: PublicEventRow) {
    const where = this.where(row);
    const listing = row.publicListing;
    return {
      id: row.id,
      name: listing?.name ?? row.event.name,
      description: listing?.description ?? "",
      startAt: row.startAt,
      endAt: row.endAt,
      placeName: where.name,
      city: where.city,
      spotsLeft: listing?.openSpots ?? 0,
      // House rules agreed with the venue owner (api#578).
      houseRules: listing?.notes ?? null,
      isPublic: listing !== null,
      hostFirstName: (row.user.name ?? "").trim().split(/\s+/)[0] || null,
      // The package's photo, else the venue's (api#601).
      photoUrl:
        row.event.template?.images[0]?.url ??
        row.venueTransactions[0]?.venue.images[0]?.url ??
        row.event.venueTransactions[0]?.venue.images[0]?.url ??
        null,
    };
  }

  /**
   * The address only for someone who joined. A private Place's also follows the
   * rule every other reader of it does: gone a day after the event, or at once
   * if it is cancelled (api#840).
   */
  private static async toDetail(
    row: PublicEventRow,
    place: Place | null,
    userId: string,
  ) {
    const joined = place !== null;
    const address = !joined
      ? null
      : row.event.place
        ? await PlaceAccessSvc.addressOf({ userId }, row.event.id)
        : this.where(row).address;
    return {
      ...this.toListing(row),
      joined,
      ticketCode: place?.ticketCode ?? null,
      address,
      // Asked whether they still go after it turned private, and no answer
      // yet; their answer once given (api#577).
      askedToStay:
        place?.askedToStayAt != null && place.staysAfterPrivate == null,
      stays: place?.staysAfterPrivate ?? null,
    };
  }
}
