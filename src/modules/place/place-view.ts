import type { Place } from "@prisma/client";
import type { AuthorizationSubject } from "../../types/permissions";
import type { PlaceEventAccess } from "./place-access";

/**
 * What a response may say about a Place (api#519, api#840).
 *
 * Public (anyone who can see the event, pending guests, lists, cards, search,
 * stamps, profiles): name, city, province or state, country.
 * Full (street address, map pin, notes): the Place's creator, and people whose
 * part in an event held there lets them in (`place-access.ts`). An admin needs
 * a grant (`PlaceAccessSvc`); no role opens an address by itself.
 *
 * The API leaves the address out, so the apps never hide one they were sent.
 */

/**
 * The Place columns any response may carry (plus `archivedAt`, for the
 * location rule). Queries that embed a Place in an event or package select
 * these, never the whole row, so a street address can't leak by accident.
 */
export const PUBLIC_PLACE_SELECT = {
  id: true,
  name: true,
  city: true,
  state: true,
  country: true,
  archivedAt: true,
} as const;

export interface PlaceViewer extends AuthorizationSubject {
  userId?: string | null;
  email?: string | null;
}

type PublicRow = Pick<Place, "id" | "name" | "city" | "state" | "country">;

type PlaceRow = PublicRow &
  Pick<
    Place,
    "creatorId" | "addressLine" | "lat" | "lng" | "notes" | "archivedAt"
  >;

export interface PublicPlace {
  type: "place";
  id: string;
  name: string;
  city: string;
  state: string | null;
  country: string;
}

export interface FullPlace extends PublicPlace {
  addressLine: string;
  lat: number;
  lng: number;
  notes: string | null;
  archived: boolean;
}

export function publicPlace(place: PublicRow): PublicPlace {
  return {
    type: "place",
    id: place.id,
    name: place.name,
    city: place.city,
    state: place.state,
    country: place.country,
  };
}

export function fullPlace(place: PlaceRow): FullPlace {
  return {
    ...publicPlace(place),
    addressLine: place.addressLine,
    lat: place.lat,
    lng: place.lng,
    notes: place.notes,
    archived: place.archivedAt !== null,
  };
}

export function canSeePlaceAddress(
  viewer: PlaceViewer | null | undefined,
  place: Pick<Place, "creatorId">,
  access: PlaceEventAccess = {},
): boolean {
  if (!viewer?.userId) return false;
  if (viewer.userId === place.creatorId) return true;
  return Boolean(
    access.guest ||
    access.eventOwner ||
    access.eventCoordinator ||
    access.supplier,
  );
}

export function placeForViewer(
  viewer: PlaceViewer | null | undefined,
  place: PlaceRow,
  access: PlaceEventAccess = {},
): PublicPlace | FullPlace {
  return canSeePlaceAddress(viewer, place, access)
    ? fullPlace(place)
    : publicPlace(place);
}
