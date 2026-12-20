import type { Place } from "@prisma/client";
import { AppError, notFound } from "../../utils/errors";
import NotificationSvc from "../notifications/user-notification.service";
import PlaceRepo from "./place.repository";
import PlaceLocationRepo from "./place-location.repository";
import AppointmentAccess from "../appointment/appointment.access";
import { can } from "../../types/permissions";
import PlaceAccessRepo from "./place-access.repository";
import PlaceAccessSvc from "./place-access.service";
import { revealsAddress } from "./place-name";
import { canSeePlaceAddress, type PlaceViewer } from "./place-view";

/** Where a Place was, kept on a change so later edits never rewrite it. */
const snapshot = (p: Place) => ({
  placeId: p.id,
  name: p.name,
  addressLine: p.addressLine,
  city: p.city,
  state: p.state,
  country: p.country,
  lat: p.lat,
  lng: p.lng,
});

type Snapshot = ReturnType<typeof snapshot>;

/** What anyone reading the history may know of a Place it went through. */
const publicSnapshot = (s: Snapshot) => ({
  placeId: s.placeId,
  name: s.name,
  city: s.city,
  state: s.state,
  country: s.country,
});

/** Whether a snapshot is the address `place` has now, not an earlier one. */
const isCurrent = (s: Snapshot, place: Place) =>
  s.placeId === place.id &&
  s.addressLine === place.addressLine &&
  s.lat === place.lat &&
  s.lng === place.lng;

const same = (a?: string | null, b?: string | null) =>
  (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

/** A different city, province or country is a material change. */
const isMaterial = (from: Place, to: Place) =>
  !same(from.city, to.city) ||
  !same(from.state, to.state) ||
  !same(from.country, to.country);

/**
 * Changing where an event at a Place is held, once booked (decision A10,
 * api#521). The change is recorded with where it was and where it went,
 * confirmed guests are told, and a material change asks each of them to
 * acknowledge it; their booking's own cancellation and refund terms still
 * apply. Never after the event has started.
 */
export default class PlaceLocationSvc {
  static async changeEventPlace(
    viewer: PlaceViewer,
    eventId: string,
    input: { placeId: string; reason: string },
  ) {
    const event = await PlaceLocationRepo.findEvent(eventId);
    if (!event) throw notFound("Event");
    // Its Event Foxer and Event Coordinators hold this; Check-in Helpers don't.
    const mayMove = await AppointmentAccess.canOnEvent(
      eventId,
      viewer.userId ?? "",
      "event:message-attendees",
    );
    if (!mayMove) {
      throw new AppError(
        "Only the event's owner or its coordinators can change where it is held.",
        403,
      );
    }
    if (!event.place) {
      throw new AppError(
        "This event is held at a venue; change venues through the event's supplier swap.",
        409,
        "NOT_AT_A_PLACE",
      );
    }
    if (["ongoing", "completed", "cancelled"].includes(event.eventStatus)) {
      throw new AppError(
        "This event has started or ended, so where it was held can't change.",
        409,
        "LOCATION_LOCKED",
      );
    }
    if (input.placeId === event.place.id) {
      throw new AppError("The event is already held there.", 409);
    }
    // The new Place is the requester's own, or the client's (their home).
    const to = await PlaceRepo.findById(input.placeId);
    const usable =
      to &&
      !to.archivedAt &&
      (to.creatorId === viewer.userId || to.creatorId === event.clientId);
    if (!to || !usable) throw notFound("Place");

    // Guests read the reason, and not all of them may see both addresses.
    if (
      [event.place, to].some((p) => revealsAddress(input.reason, p.addressLine))
    ) {
      throw new AppError(
        "Guests read the reason, so leave the street address out of it.",
        400,
        "REASON_ADDRESS",
      );
    }

    const material = isMaterial(event.place, to);
    const change = await PlaceLocationRepo.moveEvent({
      eventId,
      fromPlaceId: event.place.id,
      toPlaceId: to.id,
      fromSnapshot: snapshot(event.place),
      toSnapshot: snapshot(to),
      reason: input.reason,
      material,
      requestedById: viewer.userId!,
    });

    const guests = await PlaceLocationRepo.findConfirmedGuests(eventId);
    const told = new Set<string>();
    for (const g of guests) {
      if (told.has(g.userId)) continue;
      told.add(g.userId);
      await NotificationSvc.create({
        userId: g.userId,
        type: "EVENT_LOCATION_CHANGED",
        title: "Event location changed",
        message: material
          ? `"${event.name}" now takes place at ${to.name}, ${to.city}. Please confirm you've seen this; your booking's cancellation terms still apply.`
          : `"${event.name}" now takes place at ${to.name}, ${to.city}.`,
        metadata: { link: `/booking/${g.id}`, eventId, changeId: change.id },
      });
    }
    const [shown] = await this.forViewer(viewer, eventId, [change]);
    return { change: shown, guestsNotified: told.size };
  }

  /**
   * The history, for the people who may see where the event is now, and for
   * admins who may open an address. Anyone else gets "not found".
   */
  static async listEventChanges(viewer: PlaceViewer, eventId: string) {
    const found = (await PlaceAccessSvc.forEvents(viewer, [eventId])).get(
      eventId,
    );
    if (
      !found?.place ||
      (!canSeePlaceAddress(viewer, found.place, found.access) &&
        !can(viewer, "places:reveal-address"))
    ) {
      throw notFound("Event");
    }
    return this.forViewer(
      viewer,
      eventId,
      await PlaceLocationRepo.listChanges(eventId),
    );
  }

  /**
   * Changes as `viewer` may read them (api#840). Each Place is decided on its
   * own: taking part in the event opens the address it has now, never one it
   * had before, which may be someone else's home. A Place's creator sees it
   * wherever it appears, and an admin only with a grant on that Place.
   */
  private static async forViewer<
    T extends { fromSnapshot: unknown; toSnapshot: unknown },
  >(viewer: PlaceViewer, eventId: string, changes: T[]) {
    const current = (await PlaceAccessSvc.forEvents(viewer, [eventId])).get(
      eventId,
    );
    const seesCurrent =
      !!current?.place &&
      canSeePlaceAddress(viewer, current.place, current.access);
    const snapshots = changes.flatMap(
      (c) => [c.fromSnapshot, c.toSnapshot] as Snapshot[],
    );
    const creators = await PlaceAccessRepo.findCreators([
      ...new Set(snapshots.map((s) => s.placeId)),
    ]);
    // Asked, and recorded, once per Place for one read of the history.
    const open = new Map<string, boolean>();
    for (const { id, creatorId } of creators) {
      open.set(
        id,
        creatorId === viewer.userId ||
          (await PlaceAccessSvc.openWithGrant(viewer, id, {
            from: "location_history",
            eventId,
          })),
      );
    }
    const show = (raw: unknown) => {
      const s = raw as Snapshot;
      const visible =
        open.get(s.placeId) || (seesCurrent && isCurrent(s, current!.place!));
      return visible ? s : publicSnapshot(s);
    };
    return changes.map((c) => ({
      ...c,
      fromSnapshot: show(c.fromSnapshot),
      toSnapshot: show(c.toSnapshot),
    }));
  }

  /** A confirmed guest acknowledges a change (idempotent). */
  static async acknowledge(viewer: PlaceViewer, changeId: string) {
    const change = await PlaceLocationRepo.findChange(changeId);
    if (!change || !viewer.userId) throw notFound("Location change");
    const bookings = await PlaceLocationRepo.findGuestBookings(
      change.eventId,
      viewer.userId,
    );
    if (bookings.length === 0) throw notFound("Location change");
    await PlaceLocationRepo.acknowledge(
      change.id,
      bookings.map((b) => b.id),
    );
    return { acknowledged: true };
  }
}
