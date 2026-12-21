import { BookingStatus, EventStatus, InviteStatus } from "@prisma/client";
import { firstName, photoOf, publicImage, whereOf } from "./invitation.service";
import InvitedEventsRepo, {
  type InvitedRow,
  type InvitedWhen,
} from "./invited-events.repository";

/**
 * Where a guest stands with an event (api#844):
 * - `invited`: no answer yet;
 * - `going`, `declined`: their answer;
 * - `checked_in`: they turned up;
 * - `awaiting_host`: they asked for an invitation sent to another email;
 * - `host_declined`: the citizen who booked said no to that;
 * - `cancelled`: the event isn't happening.
 */
export type InvitedState =
  | "invited"
  | "going"
  | "declined"
  | "checked_in"
  | "awaiting_host"
  | "host_declined"
  | "cancelled";

function stateOf(row: InvitedRow): InvitedState {
  const { booking } = row;
  if (
    booking.status === BookingStatus.cancelled ||
    booking.event?.eventStatus === EventStatus.cancelled
  ) {
    return "cancelled";
  }
  if (!row.userId) {
    return row.claims[0]?.status === "pending"
      ? "awaiting_host"
      : "host_declined";
  }
  if (row.checkedIn) return "checked_in";
  if (row.inviteStatus === InviteStatus.accepted) return "going";
  return row.inviteStatus === InviteStatus.declined ? "declined" : "invited";
}

/**
 * Named fields only, as in the guest's view of a booking (api#842). A private
 * Place is its name and city here; its address has its own rule (api#840).
 * Someone who only asked for an invitation holds none, so they get no ids, and
 * after a no they aren't told where it is.
 */
function toInvited(row: InvitedRow, now: Date) {
  const { booking } = row;
  const state = stateOf(row);
  const mine = row.userId !== null;
  const where = whereOf(booking);
  const refused = !mine && row.claims[0]?.status !== "pending";
  return {
    attendeeId: mine ? row.id : null,
    bookingId: mine ? booking.id : null,
    state,
    // Who joined a public event leaves it there, not by declining.
    canAnswer:
      mine &&
      !row.joinedAt &&
      !row.checkedIn &&
      state !== "cancelled" &&
      booking.startAt > now,
    startAt: booking.startAt,
    endAt: booking.endAt,
    event: {
      name: booking.event?.name ?? null,
      category: booking.event?.eventCategory ?? null,
      photoUrl: publicImage(photoOf(booking)),
    },
    place: refused ? null : { name: where.name, city: where.city },
    hostFirstName: firstName(booking.user?.name),
    respondedAt: mine ? row.respondedAt : null,
  };
}

export type InvitedEvent = ReturnType<typeof toInvited>;

export default class InvitedEventsSvc {
  /** The events this account is a guest at. Read fresh, so a guest taken off
   * the list loses the event at once. */
  static async list(
    userId: string,
    when: InvitedWhen,
    page: number,
    limit: number,
  ) {
    const now = new Date();
    const { rows, total } = await InvitedEventsRepo.list(
      userId,
      when,
      now,
      (page - 1) * limit,
      limit,
    );
    return { events: rows.map((row) => toInvited(row, now)), total };
  }
}
