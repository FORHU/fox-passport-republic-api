import { TransactionStatus, type InviteStatus } from "@prisma/client";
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

/**
 * A booking as `viewer` may have it (api#552): its ticket and payment id are
 * for the citizen who booked and admins; for anyone else they are null.
 */
export function bookingForViewer<
  T extends Ticketed & { attendees?: AttendeeTicket[] },
>(booking: T, viewer: Viewer | undefined): T {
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

/**
 * A booking as a guest invited to it may have it (api#842): the event, when
 * and where it is, whose it is, and their own entry. What it cost, who pays,
 * the booker's email and the Suppliers' terms are not a guest's to read.
 *
 * Every field is named here on purpose. Spreading the row would hand guests
 * each column added to it later.
 */
export function bookingForGuest(booking: CachedBooking, userId: string) {
  const { event } = booking;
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
    user: booking.user && { id: booking.user.id, name: booking.user.name },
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
  return venue
    ? {
        id: venue.id,
        name: venue.name,
        address: venue.address,
        city: venue.city,
        state: venue.state,
        country: venue.country,
        lat: venue.lat,
        lng: venue.lng,
      }
    : null;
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

/** A booking as the person who just checked it in may have it. */
export function bookingForDoor<
  T extends Ticketed & {
    isGuestListLocked: boolean;
    attendees: Parameters<typeof guestForDoor>[0][];
  },
>(booking: T, viewer: Viewer | undefined) {
  const visible = bookingForViewer(booking, viewer);
  if (seesWholeBooking(booking, viewer)) return visible;
  return {
    ...visible,
    attendees: booking.isGuestListLocked
      ? booking.attendees.filter(isOnList).map(guestForDoor)
      : [],
    attendeeCount: booking.attendees.filter(isOnList).length,
  };
}
