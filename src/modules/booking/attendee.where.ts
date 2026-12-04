import { InviteStatus, Prisma } from "@prisma/client";

/**
 * A guest still on the list. A guest the citizen who booked took off after
 * inviting them stays as `cancelled` (api#569), so their link fails cleanly,
 * but they no longer take a place, appear in any guest list or at the door,
 * or read the booking. The apps only know pending, accepted and declined.
 */
export const ON_LIST: Prisma.BookingAttendeeWhereInput = {
  inviteStatus: { not: InviteStatus.cancelled },
};

export const isOnList = (a: { inviteStatus: InviteStatus }) =>
  a.inviteStatus !== InviteStatus.cancelled;
