import type { InviteStatus } from "@prisma/client";
import { can } from "../../types/permissions";
import { isOnList } from "./attendee.where";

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
