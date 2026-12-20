import type { FullPlace, PublicPlace } from "../place/place-view";

/**
 * Where a booking's event is, for the ticket's Directions button.
 *
 * The exact spot is only shared once the booking is confirmed, so every other
 * status gets `null`. The booked venue's spot comes first (a booking on a
 * venue is held there); an event package with no venue line falls back to its
 * template's. A place with only one of the two coordinates is not a place.
 *
 * An event at a private Place has no spot here, and not its template's either:
 * `withViewerPlace` adds it, for the people who may see it (api#840).
 */

export type Spot = { lat: number | null; lng: number | null };

/** A photo row as the reads select it; private files have an empty `url`. */
type Photo = { url: string };

/** The booked venue, as the two ticket reads select it. */
type VenueSource = Spot & {
  name?: string | null;
  address?: string | null;
  city?: string | null;
  images?: Photo[];
};

/** What the two ticket reads load alongside the booking to work this out. */
export type PlaceSource = {
  status: string;
  event: object & {
    placeId?: string | null;
    template?: (Spot & { images?: Photo[] }) | null;
  };
  venueTransactions?: { venue: VenueSource }[];
};

const NO_SPOT: Spot = { lat: null, lng: null };

function whole(spot: Spot | null | undefined): Spot | null {
  return spot && spot.lat != null && spot.lng != null
    ? { lat: spot.lat, lng: spot.lng }
    : null;
}

export function placeOf(booking: PlaceSource): Spot {
  if (booking.status !== "confirmed" || booking.event.placeId) return NO_SPOT;
  return (
    whole(booking.venueTransactions?.[0]?.venue) ??
    whole(booking.event.template) ??
    NO_SPOT
  );
}

function firstUrl(images: Photo[] | undefined): string | null {
  const url = images?.[0]?.url?.trim();
  return url ? url : null;
}

/**
 * The ticket's photo: the booked venue's first, else the package's. A photo
 * is public listing content, so it is shared whatever the status.
 */
export function photoOf(booking: PlaceSource): string | null {
  return (
    firstUrl(booking.venueTransactions?.[0]?.venue.images) ??
    firstUrl(booking.event.template?.images)
  );
}

/**
 * The booked venue's name and "address, city". Like the spot, only once the
 * booking is confirmed.
 */
export function venueOf(booking: PlaceSource): {
  venueName: string | null;
  venueAddress: string | null;
} {
  const venue = booking.venueTransactions?.[0]?.venue;
  if (booking.status !== "confirmed" || !venue) {
    return { venueName: null, venueAddress: null };
  }
  const address = [venue.address, venue.city]
    .map((part) => part?.trim())
    .filter((part): part is string => !!part)
    .join(", ");
  return {
    venueName: venue.name?.trim() || null,
    venueAddress: address || null,
  };
}

/**
 * The booking as the app reads it: the event now carries `lat`, `lng`,
 * `imageUrl`, `venueName` and `venueAddress`, and the helper rows used to
 * find them are not part of the answer.
 */
export function withPlace<T extends PlaceSource>(booking: T) {
  const { venueTransactions: _venues, ...rest } = booking;
  const { template: _template, ...event } = booking.event;
  const spot = placeOf(booking);
  return {
    ...rest,
    event: {
      ...event,
      lat: spot.lat,
      lng: spot.lng,
      imageUrl: photoOf(booking),
      ...venueOf(booking),
    },
  };
}

/**
 * A booking with its event's private Place as this viewer may see it: `place`
 * is null at a Venue, name and city for most, and the whole address for those
 * `PlaceAccessSvc` lets in. Worked out for every request, after the cache.
 *
 * Its spot stays inside `place`. The event's own `lat` and `lng` stay null:
 * app versions in use save those on the device and put them on public maps.
 */
export function withViewerPlace<T extends { event?: object | null }>(
  booking: T,
  place: PublicPlace | FullPlace | undefined,
): T {
  if (!booking.event) return booking;
  return {
    ...booking,
    event: {
      ...booking.event,
      place: place ?? null,
    },
  };
}
