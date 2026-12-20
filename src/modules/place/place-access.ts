import { EventStatus } from "@prisma/client";
import { EVENT_ORGANIZER_GRACE_MS } from "../appointment/appointment.access";

/**
 * Who, because of their part in an event, may see the address of the private
 * Place it is held at (api#840). Everything that can carry the address asks
 * here, on every request, from the current rows: nothing is cached.
 *
 * A role never grants it. Only a relationship to the event does, and only
 * while it lasts:
 *
 * - the Event Foxer and its appointed Event Coordinators: until seven days
 *   after the scheduled end;
 * - a Supplier with an approved line, and a guest with a place on a paid, free
 *   or ₱0 booking: until 24 hours after the scheduled end.
 *
 * A cancelled event ends all of them at once. The scheduled end is the event's
 * `endAt` as it is now, so a moved event moves the window.
 */

/** How long guests and Suppliers keep the address after the scheduled end. */
export const PARTICIPANT_GRACE_MS = 24 * 60 * 60 * 1000;

/** Whether guests and Suppliers of an event that ends at `endAt` still have it. */
export const isParticipantWindowOpen = (endAt: Date, now: Date) =>
  now.getTime() - endAt.getTime() < PARTICIPANT_GRACE_MS;

/** The viewer's live part in an event held at a Place. */
export interface PlaceEventAccess {
  guest?: boolean;
  eventOwner?: boolean;
  eventCoordinator?: boolean;
  supplier?: boolean;
}

/** What the rule reads about one event and one viewer. */
export interface PlaceEventFacts {
  eventStatus: EventStatus;
  /** The scheduled end, as it is now. */
  endAt: Date;
  isOrganizer: boolean;
  /** An active appointment as Event Coordinator; never a Check-in Helper. */
  isCoordinator: boolean;
  hasApprovedLine: boolean;
  /** Booked it, accepted an invitation bound to this account, or joined. */
  hasPlace: boolean;
}

export function eventAccessFrom(
  facts: PlaceEventFacts,
  now: Date,
): PlaceEventAccess {
  if (facts.eventStatus === EventStatus.cancelled) return {};
  const sinceEnd = now.getTime() - facts.endAt.getTime();
  const running = sinceEnd < EVENT_ORGANIZER_GRACE_MS;
  const takingPart = isParticipantWindowOpen(facts.endAt, now);
  return {
    eventOwner: running && facts.isOrganizer,
    eventCoordinator: running && facts.isCoordinator,
    supplier: takingPart && facts.hasApprovedLine,
    guest: takingPart && facts.hasPlace,
  };
}
