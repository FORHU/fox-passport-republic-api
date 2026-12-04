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
};

/**
 * A booking as `viewer` may have it (api#552): its ticket and payment id are
 * for the citizen who booked and admins; for anyone else they are null.
 */
export function bookingForViewer<T extends Ticketed>(
  booking: T,
  viewer: Viewer | undefined,
): T {
  if (seesWholeBooking(booking, viewer)) return booking;
  return { ...booking, ticketCode: null, stripePaymentId: null };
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
  if (seesWholeBooking(booking, viewer)) return booking;
  return {
    ...bookingForViewer(booking, viewer),
    attendees: booking.isGuestListLocked
      ? booking.attendees.filter(isOnList).map(guestForDoor)
      : [],
    attendeeCount: booking.attendees.filter(isOnList).length,
  };
}
