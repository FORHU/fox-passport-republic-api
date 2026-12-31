import {
  TransactionStatus,
  type BookingStatus,
  type InviteStatus,
} from "@prisma/client";
import type { BookingWithRelations } from "../../types/prisma";
import type { Jsonified } from "../../utils/cache.util";
import { can } from "../../types/permissions";
import { isOnList } from "./attendee.where";

/** A booking as it comes out of the cache. */
type CachedBooking = Jsonified<BookingWithRelations>;

interface Viewer {
  userId?: string;
  systemRole?: string;
}

/** Whether `viewer` may see all of a booking: they made it, or are an admin. */
export function seesWholeBooking(
  booking: { userId: string },
  viewer: Viewer | undefined,
): boolean {
  return (
    (!!viewer?.userId && booking.userId === viewer.userId) ||
    can(viewer?.systemRole, "bookings:read:all")
  );
}

type Ticketed = {
  userId: string;
  ticketCode?: string | null;
  stripePaymentId?: string | null;
  status?: string;
  totalAmount?: number | string | { toNumber(): number };
};

type AttendeeTicket = { ticketCode?: string | null };

function hasActiveTickets(booking: Ticketed): boolean {
  return (
    ["confirmed", "active", "completed"].includes(booking.status ?? "") &&
    (!!booking.stripePaymentId || Number(booking.totalAmount) === 0)
  );
}

/** An attendee ticket as exposed within the context of its booking. */
export function guestTicketForBooking<T extends AttendeeTicket>(
  booking: Ticketed,
  attendee: T,
): T {
  return hasActiveTickets(booking)
    ? attendee
    : { ...attendee, ticketCode: null };
}

const SUPPLIER_LINES = [
  "assetTransactions",
  "serviceTransactions",
  "venueTransactions",
] as const;

type SupplierLines = {
  [key in (typeof SUPPLIER_LINES)[number]]?: object[] | null;
};

/**
 * An event's or booking's Supplier lines without why a Supplier declined and
 * their note. Those are between the Event Foxer and that Supplier (api#476),
 * so only the event's host and admins get them (api#821).
 */
export function withoutDeclineReasons<T extends SupplierLines>(
  record: T,
  hostId: string | null | undefined,
  viewer: Viewer | undefined,
): T {
  const isHost = !!viewer?.userId && viewer.userId === hostId;
  if (isHost || can(viewer?.systemRole, "bookings:read:all")) return record;
  const copy = { ...record };
  for (const key of SUPPLIER_LINES) {
    const lines = record[key];
    if (!lines) continue;
    copy[key] = lines.map((line) => {
      const rest: Record<string, unknown> = { ...line };
      delete rest.declineReason;
      delete rest.declineNote;
      return rest;
    }) as T[typeof key];
  }
  return copy;
}

/**
 * A booking as `viewer` may have it (api#552): its ticket and payment id are
 * for the citizen who booked and admins; for anyone else they are null. A
 * Supplier's reason for declining is for the event's host and admins.
 */
export function bookingForViewer<
  T extends Ticketed &
    SupplierLines & {
      attendees?: AttendeeTicket[];
      event?: { organizerId?: string | null } | null;
    },
>(row: T, viewer: Viewer | undefined): T {
  const booking = withoutDeclineReasons(row, row.event?.organizerId, viewer);
  const ticketActive = hasActiveTickets(booking);
  const activated = ticketActive
    ? booking
    : ({
        ...booking,
        ticketCode: null,
        attendees: booking.attendees?.map((attendee) =>
          guestTicketForBooking(booking, attendee),
        ) as T["attendees"],
      } as T);
  if (seesWholeBooking(booking, viewer)) return activated;
  return { ...activated, ticketCode: null, stripePaymentId: null };
}

interface BasicBooking {
  id: string;
  eventId: string;
  userId: string;
  status: BookingStatus;
  startAt: Date | string;
  endAt: Date | string;
  guestCount: number;
  isGuestListLocked: boolean;
  user?: { id?: string; name: string } | null;
  event?: {
    id: string;
    name: string;
    eventCategory: string;
    eventStatus: string;
    startAt: Date | string;
    endAt: Date | string;
    targetCity: string | null;
    targetState: string | null;
    targetCountry: string | null;
    placeId: string | null;
    host?: { id: string; name: string; imgId: string | null } | null;
  } | null;
}

/**
 * What anyone with a part in a booking may know of it (api#842): the event,
 * when and roughly where it is, and whose it is. What it cost, who pays, the
 * booker's email and the Suppliers' terms take a permission of their own.
 *
 * Every field is named here on purpose. Spreading the row would hand out each
 * column added to it later.
 */
export function bookingBasics(booking: BasicBooking) {
  const { event, user } = booking;
  return {
    id: booking.id,
    eventId: booking.eventId,
    userId: booking.userId,
    status: booking.status,
    startAt: booking.startAt,
    endAt: booking.endAt,
    guestCount: booking.guestCount,
    isGuestListLocked: booking.isGuestListLocked,
    ticketCode: null,
    user: user && { id: booking.userId, name: user.name },
    event: event && {
      id: event.id,
      name: event.name,
      eventCategory: event.eventCategory,
      eventStatus: event.eventStatus,
      startAt: event.startAt,
      endAt: event.endAt,
      targetCity: event.targetCity,
      targetState: event.targetState,
      targetCountry: event.targetCountry,
      placeId: event.placeId,
      host: event.host,
    },
  };
}

/** A booking as a guest invited to it may have it: with their own entry. */
export function bookingForGuest(booking: CachedBooking, userId: string) {
  return {
    ...bookingBasics(booking),
    venue: venueForGuest(booking),
    attendees: booking.attendees
      .filter((a) => a.userId === userId)
      .map((a) => ({
        id: a.id,
        bookingId: a.bookingId,
        userId: a.userId,
        firstName: a.firstName,
        lastName: a.lastName,
        email: a.email,
        phone: a.phone,
        inviteStatus: a.inviteStatus,
        ticketCode: guestTicketForBooking(booking, a).ticketCode,
        checkedIn: a.checkedIn,
        joinedAt: a.joinedAt,
        askedToStayAt: a.askedToStayAt,
        staysAfterPrivate: a.staysAfterPrivate,
        invitedAt: a.invitedAt,
        respondedAt: a.respondedAt,
      })),
  };
}

type VenueLine = NonNullable<CachedBooking["venueTransactions"]>[number];

/**
 * A booked Venue's own line, for its Mayor and staff. What was agreed for it
 * is the Mayor's to read; the staff's permission covers bookings, not sales.
 */
export function venueLineForStaff(line: VenueLine, isMayor: boolean) {
  return {
    id: line.id,
    venueId: line.venueId,
    status: line.status,
    ...(isMayor && { agreedPrice: line.agreedPrice }),
    venue: publicVenue(line.venue),
  };
}

const publicVenue = (venue: VenueLine["venue"]) => ({
  id: venue.id,
  name: venue.name,
  address: venue.address,
  city: venue.city,
  state: venue.state,
  country: venue.country,
  lat: venue.lat,
  lng: venue.lng,
});

/**
 * The Venue it is held at, as its public listing shows it, once the booking is
 * confirmed. Not the Supplier line it comes from, which carries the price.
 */
function venueForGuest(booking: CachedBooking) {
  if (!["confirmed", "active", "completed"].includes(booking.status)) {
    return null;
  }
  const venue = booking.venueTransactions?.find(
    (tx) => tx.status === TransactionStatus.approved,
  )?.venue;
  return venue ? publicVenue(venue) : null;
}

/** What whoever checks guests in needs of one; never contacts or codes. */
export function guestForDoor(a: {
  id: string;
  firstName: string;
  lastName: string;
  inviteStatus: InviteStatus;
  checkedIn: boolean;
}) {
  return {
    id: a.id,
    firstName: a.firstName,
    lastName: a.lastName,
    inviteStatus: a.inviteStatus,
    checkedIn: a.checkedIn,
  };
}

/**
 * A booking as the person who just checked it in may have it: the basics and
 * who is on the list, and what it cost only for whoever `seesSales`.
 */
export function bookingForDoor<
  T extends Ticketed &
    BasicBooking & {
      checkedIn: boolean;
      attendees: Parameters<typeof guestForDoor>[0][];
    },
>(booking: T, viewer: Viewer | undefined, seesSales: boolean) {
  const visible = bookingForViewer(booking, viewer);
  if (seesWholeBooking(booking, viewer)) return visible;
  return {
    ...(seesSales
      ? visible
      : { ...bookingBasics(booking), checkedIn: booking.checkedIn }),
    attendees: booking.isGuestListLocked
      ? booking.attendees.filter(isOnList).map(guestForDoor)
      : [],
    attendeeCount: booking.attendees.filter(isOnList).length,
  };
}
