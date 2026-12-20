import { AppError, notFound } from "../../utils/errors";
import { isPhAddress, isPhilippines } from "../locations/ph-geo";
import PlaceRepo from "./place.repository";
import { can } from "../../types/permissions";
import PlaceAccessSvc from "./place-access.service";
import { revealsAddress } from "./place-name";
import {
  canSeePlaceAddress,
  fullPlace,
  publicPlace,
  type PlaceViewer,
} from "./place-view";

export interface PlaceInput {
  name: string;
  addressLine: string;
  city: string;
  state?: string | null;
  country?: string;
  lat: number;
  lng: number;
  notes?: string | null;
}

const blankToNull = (v?: string | null) => (v?.trim() ? v.trim() : null);

/**
 * A Philippine address must name a real city in a real province, the same
 * check the venue builder makes. Elsewhere the text is taken as given.
 */
function checkAddress(p: {
  city: string;
  state: string | null;
  country: string;
}) {
  if (isPhilippines(p.country) && !isPhAddress(p.state ?? undefined, p.city)) {
    throw new AppError(
      "Pick the province and a city in it from the list.",
      400,
      "PLACE_ADDRESS",
    );
  }
}

/** The name is public, so it can't hold the address that isn't (api#840). */
function checkName(p: { name: string; addressLine: string }) {
  if (revealsAddress(p.name, p.addressLine)) {
    throw new AppError(
      "The name is shown to everyone, so leave the street address out of it.",
      400,
      "PLACE_NAME_ADDRESS",
    );
  }
}

/**
 * Places: non-commercial event locations (epic #517, api#518). Any signed-in
 * account may make one: every account is a Citizen, and Provider Foxers make
 * them for their packages. A Place is private to its creator; events held
 * there show it to others through `placeForViewer` (api#519).
 */
export default class PlaceSvc {
  static async create(creatorId: string, input: PlaceInput) {
    const data = {
      name: input.name.trim(),
      addressLine: input.addressLine.trim(),
      city: input.city.trim(),
      state: blankToNull(input.state),
      country: input.country?.trim() || "Philippines",
      lat: input.lat,
      lng: input.lng,
      notes: blankToNull(input.notes),
    };
    checkAddress(data);
    checkName(data);
    return fullPlace(await PlaceRepo.create({ ...data, creatorId }));
  }

  static async listMine(creatorId: string) {
    return (await PlaceRepo.listByCreator(creatorId)).map(fullPlace);
  }

  /**
   * One Place, for its creator. The people who review packages get its public
   * fields, and an admin with a live grant on it the address, recorded
   * (api#840). Anyone else gets "not found": outside an event a Place is
   * private, so there is nothing public to show.
   */
  static async get(viewer: PlaceViewer, id: string) {
    const place = await PlaceRepo.findById(id);
    if (!place) throw notFound("Place");
    if (canSeePlaceAddress(viewer, place)) return fullPlace(place);
    if (await PlaceAccessSvc.openWithGrant(viewer, id, { from: "place" })) {
      return fullPlace(place);
    }
    if (can(viewer, "queue:read")) return publicPlace(place);
    throw notFound("Place");
  }

  /**
   * A Place someone may hold their own package or event at: theirs, and not
   * archived (api#520). Anyone else's is "not found", as everywhere.
   */
  static async assertUsableBy(userId: string, placeId: string) {
    const place = await PlaceRepo.findById(placeId);
    if (!place || place.creatorId !== userId) throw notFound("Place");
    if (place.archivedAt) {
      throw new AppError("This place is archived.", 409, "PLACE_ARCHIVED");
    }
    return place;
  }

  /**
   * The Place an event is held at, as this viewer may see it (api#520): the
   * full address for the people taking part (`place-access.ts`) and an admin
   * with a live grant on it, name and city for anyone else.
   */
  static async getForEvent(viewer: PlaceViewer, eventId: string) {
    const found = (await PlaceAccessSvc.forEvents(viewer, [eventId])).get(
      eventId,
    );
    if (!found?.place) throw notFound("Place");
    const { place, access } = found;
    const open =
      canSeePlaceAddress(viewer, place, access) ||
      (await PlaceAccessSvc.openWithGrant(viewer, place.id, {
        from: "event",
        eventId,
      }));
    return open ? fullPlace(place) : publicPlace(place);
  }

  /** A Place's private spot, for a check inside the API. Never return it. */
  static async spotOf(id: string) {
    const place = await PlaceRepo.findById(id);
    return place && { lat: place.lat, lng: place.lng };
  }

  /**
   * Deleting an account deletes its Places, and a Place an event or package
   * is held at can't go (api#520). Say so before anything is touched.
   */
  static async assertCreatorDeletable(userId: string) {
    const uses = await PlaceRepo.countUsesByCreator(userId);
    if (uses.templates + uses.events + uses.changes > 0) {
      throw new AppError(
        "This account has places that events or packages are held at, so it can't be deleted. Contact support.",
        409,
        "PLACE_IN_USE",
      );
    }
  }

  /** Only the creator edits, and never an archived Place. */
  private static async ownLive(creatorId: string, id: string) {
    const place = await PlaceRepo.findById(id);
    if (!place || place.creatorId !== creatorId) throw notFound("Place");
    if (place.archivedAt) {
      throw new AppError("This place is archived.", 409, "PLACE_ARCHIVED");
    }
    return place;
  }

  static async update(
    creatorId: string,
    id: string,
    patch: Partial<PlaceInput>,
  ) {
    const place = await this.ownLive(creatorId, id);
    // Once a guest's booking at it is confirmed, the address is theirs to
    // rely on: a change goes through the event's recorded location change
    // (api#521), never an edit in place.
    if (await PlaceRepo.hasConfirmedBookings(id)) {
      throw new AppError(
        "Guests have confirmed bookings at this place. Change the event's location instead, so they are told.",
        409,
        "PLACE_LOCKED",
      );
    }
    const next = {
      name: patch.name?.trim() ?? place.name,
      addressLine: patch.addressLine?.trim() ?? place.addressLine,
      city: patch.city?.trim() ?? place.city,
      state: patch.state === undefined ? place.state : blankToNull(patch.state),
      country:
        patch.country === undefined
          ? place.country
          : patch.country.trim() || "Philippines",
      lat: patch.lat ?? place.lat,
      lng: patch.lng ?? place.lng,
      notes: patch.notes === undefined ? place.notes : blankToNull(patch.notes),
    };
    checkAddress(next);
    checkName(next);
    return fullPlace(await PlaceRepo.update(id, next));
  }

  /**
   * Deletes a Place nothing uses, so its address and coordinates are gone;
   * archives one that a package, event, match request, stamp or location
   * change points at, so those keep it (api#641). An archived Place that
   * nothing uses is removed on a second delete.
   */
  static async archive(creatorId: string, id: string) {
    const place = await PlaceRepo.findById(id);
    if (!place || place.creatorId !== creatorId) throw notFound("Place");
    if (
      (await PlaceRepo.countUses(id)) === 0 &&
      (await PlaceRepo.deleteIfUnused(id))
    ) {
      return { id: place.id, removed: true as const };
    }
    const archived = place.archivedAt
      ? place
      : await PlaceRepo.update(id, { archivedAt: new Date() });
    return { ...fullPlace(archived), removed: false as const };
  }
}
