import { AppError, notFound } from "../../utils/errors";
import FileSvc from "../file/file.service";
import VenueRepo from "./venue.repository";
import { closedDayKeys, closedWeekdays } from "../availability/blocked-days";
import AppointmentAccess from "../appointment/appointment.access";
import { venueCache } from "../../utils/cache-namespaces";
import { fingerprint } from "../../utils/cache.util";
import {
  VenueStatus,
  BillingRate,
  VenueCategory,
  SystemRole,
  VenueCoverage,
  Prisma,
} from "@prisma/client";
import {
  LngLat,
  validatePolygon,
  polygonCentroid,
  polygonsOverlap,
  pointInPolygon,
} from "../../utils/geo";
import { isPhAddress, isPhilippines } from "../locations/ph-geo";
import {
  assertListingPrice,
  PUBLISH_NEEDS_DESCRIPTION,
  PUBLISH_NEEDS_IMAGE,
} from "../../utils/listing-images";

/**
 * Five minutes.
 *
 * Venues are the slowest-changing thing in the system - a venue is created
 * once, edited rarely, and approved once - and the reads are the expensive
 * kind: joins onto the mayor and images, and for the overlap candidates every
 * live venue in the database. The writes retire the namespace outright, so the
 * TTL bounds orphans rather than staleness.
 */
const VENUE_TTL = 300;

/**
 * What an Organizer with `venue:edit-listing` may change on `updateVenue`:
 * how the Venue is described and shown. Everything else — its name, kind,
 * capacity, every price and deposit, where it is, its status, policies and
 * hours, and what it recommends — stays with the Mayor (ADR 0005).
 */
const ORGANIZER_EDITABLE_VENUE_FIELDS = new Set<string>([
  "description",
  "imgIds",
  "videoFileId",
  "amenities",
  "facilities",
  "parkingInformation",
  "accessibilityInformation",
  "entranceInstructions",
  "floorPlanUrls",
  "seatingLayoutUrls",
]);

/**
 * Event Coordinators (`organizer`) are hired/appointed separately through the
 * Event Manager / Venue Appointment flow rather than bundled as generic venue
 * staff (app#397). Strip any "Event Coordinator" entries from venue staffing
 * writes while keeping all other staff roles intact.
 */
export function sanitizeVenueStaffing(staffing?: string[]): string[] {
  if (!Array.isArray(staffing)) return [];
  return staffing.filter(
    (s) =>
      typeof s === "string" && s.trim().toLowerCase() !== "event coordinator",
  );
}

/**
 * Dedicated Venue Policies handling (api#433).
 * Trims, excludes empty strings, and deduplicates policies.
 */
export function sanitizeVenuePolicies(policies?: string[]): string[] {
  if (!Array.isArray(policies)) return [];
  const seen = new Set<string>();
  const sanitized: string[] = [];
  for (const p of policies) {
    if (typeof p !== "string") continue;
    const trimmed = p.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    sanitized.push(trimmed);
  }
  return sanitized;
}

/**
 * A venue is found by its address, so publishing one needs a street and, in
 * the Philippines, a real province → city/municipality → barangay chain from
 * the PSGC list. Drafts are exempt: they can be saved half-filled.
 */
function assertPublishableAddress(v: {
  address?: string | null;
  country?: string | null;
  state?: string | null;
  city?: string | null;
  district?: string | null;
}) {
  if (!v.address?.trim()) {
    throw new AppError("A street address is required to publish a venue", 400);
  }
  if (!isPhilippines(v.country)) return;
  if (!v.state || !v.city || !v.district) {
    throw new AppError(
      "Province, city or municipality, and barangay are required for a venue in the Philippines",
      400,
    );
  }
  if (!isPhAddress(v.state, v.city, v.district)) {
    throw new AppError(
      `${v.district}, ${v.city}, ${v.state} is not a recognised barangay - pick each one from the list`,
      400,
    );
  }
}

function assertVenuePrice(
  status: VenueStatus,
  price: number | Prisma.Decimal | null | undefined,
) {
  try {
    assertListingPrice(status, price == null ? price : Number(price));
  } catch (e: unknown) {
    throw new AppError((e as Error).message, 400);
  }
}

/**
 * Everything a venue needs before it leaves `draft` (api#365, api#662). A draft
 * may be saved with only a name, its required columns stored blank (see
 * createVenue), so publishing - on create or later from the draft - checks them
 * all here.
 */
function assertPublishableVenue(v: {
  description?: string | null;
  category?: string | null;
  capacity?: number | null;
  price?: number | Prisma.Decimal | null;
  address?: string | null;
  country?: string | null;
  state?: string | null;
  city?: string | null;
  district?: string | null;
  imageCount: number;
}) {
  if (!v.description?.trim()) {
    throw new AppError(PUBLISH_NEEDS_DESCRIPTION, 400);
  }
  if (
    !v.category ||
    !(Object.values(VenueCategory) as string[]).includes(v.category)
  ) {
    throw new AppError("Pick a venue category before publishing", 400);
  }
  if (!v.capacity || v.capacity < 1) {
    throw new AppError("Capacity must be at least 1", 400);
  }
  if (!v.city?.trim() || !v.country?.trim()) {
    throw new AppError("City and country are required to publish a venue", 400);
  }
  if (v.imageCount === 0) {
    throw new AppError(PUBLISH_NEEDS_IMAGE, 400);
  }
  assertPublishableAddress(v);
  assertVenuePrice(VenueStatus.pending, v.price);
}

export default class VenueSvc {
  /**
   * Admins may act on any venue; everyone else must own it.
   *
   * This takes a `SystemRole` specifically. It previously accepted a loose
   * string and also matched `"venueFoxer"`, which would have let any
   * VenueFoxer mutate any other VenueFoxer's venue had a RoleType ever been
   * passed in — ownership is the correct check for them, and it happens below.
   */
  private static isAdminRole(role?: SystemRole) {
    return role === "admin";
  }

  // Throws if the given service-area polygon overlaps a live (pending or
  // available) venue's polygon. `excludeId` lets an update check against
  // every venue but itself.
  private static async assertNoOverlap(boundary: LngLat[], excludeId?: string) {
    const candidates = await VenueRepo.findLiveVenuesWithBoundary(excludeId);

    for (const other of candidates) {
      if (!other.boundary) continue;
      const otherRing = other.boundary as unknown as LngLat[];
      if (polygonsOverlap(boundary, otherRing)) {
        throw new AppError(
          `This venue's service area overlaps an existing venue: "${other.name}". Adjust the shape so they don't intersect.`,
          409,
        );
      }
    }
  }

  // ───────────────────────────────────────────────────────────
  // CREATE
  // ───────────────────────────────────────────────────────────

  static async createVenue(data: {
    mayorId: string;
    name: string;
    // Optional only for a draft; the controller and assertPublishableVenue
    // require them for anything else.
    description?: string;
    category?: VenueCategory;
    capacity?: number;
    address?: string;
    city?: string;
    state?: string;
    district?: string;
    country?: string;
    lat?: number;
    lng?: number;
    boundary?: LngLat[];
    imgIds?: string[];
    videoFileId?: string | null;
    spaceType?: string[];
    amenities?: string[];
    techAv?: string[];
    staffing?: string[];
    policies?: string[];
    status?: VenueStatus;
    price?: number;
    extraGuestRate?: number;
    billingRate?: BillingRate;
    cancellationPolicyId?: string;

    facilities?: string[];
    recommendedCapacity?: number;
    seatingArrangements?: string[];
    stageConfig?: string;
    setupOptions?: string[];
    operatingHours?: Prisma.InputJsonValue;
    coverageArea?: VenueCoverage | null;
    blockedDates?: Date[];
    minBookingTime?: number;
    depositRequirements?: string;
    floorPlanUrls?: string[];
    seatingLayoutUrls?: string[];
    parkingInformation?: string;
    accessibilityInformation?: string;
    entranceInstructions?: string;
    recommendedAssets?: string[];
    recommendedServices?: string[];
  }) {
    // Business logic: validate business rules before creation
    if (data.price && data.price < 0) {
      throw new AppError("Price cannot be negative", 400);
    }
    if (data.capacity !== undefined && data.capacity < 1) {
      throw new AppError("Capacity must be at least 1", 400);
    }
    if (data.imgIds && data.imgIds.length > 5) {
      throw new AppError("A maximum of 5 images is allowed", 400);
    }

    // Every venue goes through admin review before it's live. `available`,
    // `rejected`, and `archived` are review-controlled states — only the
    // admin approve/reject endpoints may set them, so a create request can
    // only ever land on `draft` or `pending`, never anything the caller
    // claims beyond that. (This used to also let the venue_authority perk
    // skip straight to `available`, but that perk is granted at passport
    // level 1 — nearly every venueFoxer had it, so the review queue was
    // being bypassed by default rather than as an exception.)
    const finalStatus =
      data.status === VenueStatus.draft
        ? VenueStatus.draft
        : VenueStatus.pending;

    let centroid: { lat: number; lng: number } | undefined;

    if (finalStatus !== VenueStatus.draft) {
      assertPublishableVenue({ ...data, imageCount: data.imgIds?.length ?? 0 });
      if (data.boundary) {
        const validationError = validatePolygon(data.boundary);
        if (validationError) throw new AppError(validationError, 400);

        await this.assertNoOverlap(data.boundary);
        centroid = polygonCentroid(data.boundary);
      }
    }

    const { boundary, recommendedAssets, recommendedServices, ...rest } = data;
    const venue = await VenueRepo.createVenue({
      ...rest,
      // The columns are required, but a draft may not have these yet: they
      // are stored blank until it is published (api#365).
      description: data.description ?? "",
      category: data.category ?? "",
      capacity: data.capacity ?? 0,
      address: data.address ?? "",
      city: data.city ?? "",
      country: data.country ?? "",
      state: data.state ?? undefined,
      lat: centroid?.lat ?? data.lat,
      lng: centroid?.lng ?? data.lng,
      boundary: boundary as unknown as Prisma.InputJsonValue | undefined,
      imgIds: data.imgIds ?? [],
      videoFileId: await FileSvc.listingVideo(data.mayorId, data.videoFileId),
      spaceType: data.spaceType ?? [],
      amenities: data.amenities ?? [],
      techAv: data.techAv ?? [],
      staffing: sanitizeVenueStaffing(data.staffing),
      policies: sanitizeVenuePolicies(data.policies),
      status: finalStatus,
      price: data.price ?? 0,
      billingRate: (data.billingRate as BillingRate) ?? BillingRate.daily,
      cancellationPolicyId: data.cancellationPolicyId,

      facilities: data.facilities ?? [],
      recommendedCapacity: data.recommendedCapacity,
      seatingArrangements: data.seatingArrangements ?? [],
      stageConfig: data.stageConfig,
      setupOptions: data.setupOptions ?? [],
      operatingHours: data.operatingHours
        ? (data.operatingHours as Prisma.InputJsonValue)
        : undefined,
      blockedDates: data.blockedDates ?? [],
      minBookingTime: data.minBookingTime,
      depositRequirements: data.depositRequirements,
      floorPlanUrls: data.floorPlanUrls ?? [],
      seatingLayoutUrls: data.seatingLayoutUrls ?? [],
      parkingInformation: data.parkingInformation,
      accessibilityInformation: data.accessibilityInformation,
      entranceInstructions: data.entranceInstructions,

      ...(recommendedAssets?.length && {
        recommendedAssets: {
          connect: recommendedAssets.map((id) => ({ id })),
        },
      }),
      ...(recommendedServices?.length && {
        recommendedServices: {
          connect: recommendedServices.map((id) => ({ id })),
        },
      }),
    });

    return venue;
  }

  // ───────────────────────────────────────────────────────────
  // READ — Delegate all queries to repository
  // ───────────────────────────────────────────────────────────

  static async getVenues(filters?: {
    mayorId?: string;
    hostId?: string;
    page?: number;
    limit?: number;
    north?: number;
    south?: number;
    east?: number;
    west?: number;
    category?: VenueCategory;
    lightweight?: boolean;
    search?: string;
  }) {
    // Only the database read is cached. The enrichment below reaches into
    // `passport` for perks and badges, which live on their own lifetime and are
    // not this namespace's to retire - caching the enriched result would tie a
    // venue entry to a perk expiring.
    const { venues, total } = await venueCache.cached(
      `list:${fingerprint(filters ?? {})}`,
      VENUE_TTL,
      () => VenueRepo.findAllVenues(filters),
    );

    if (filters?.lightweight) {
      return { venues, total };
    }

    const { default: PassportSvc } =
      await import("../passport/passport.service");
    const sorted = await PassportSvc.sortByFeaturedPerk(
      venues,
      "venue_spotlight",
      "mayorId",
    );
    // Add city_badge / mayor_verified badge for each venue owner
    const enriched = await PassportSvc.enrichWithOwnerBadge(
      sorted,
      ["mayor_verified", "city_badge"],
      "mayorId",
    );
    return { venues: enriched, total };
  }

  static async getVenueById(id: string, requesterId?: string) {
    // The row is shared; `viewerHasVipAccess` below is not, and is computed per
    // request outside the cached block. The two `throw`s stay outside as well:
    // `cached` stores a resolved value, so an error is not something it can
    // serve, and an archived venue must keep failing after the entry is warm.
    const venue = await venueCache.cached(`byId:${id}`, VENUE_TTL, () =>
      VenueRepo.findVenueById(id),
    );

    if (!venue) throw notFound("Venue");
    if (venue.status === VenueStatus.archived)
      throw new AppError("Venue has been removed", 404);
    // This is the public, unauthenticated single-venue read (search already
    // filters to `available` in VenueRepo.findAllVenues) — without this, a
    // venue's direct URL made it fully viewable/bookable while still
    // `pending` review, `draft`, or `rejected`, to anyone who had the link.
    // The Mayor previewing their own unpublished venue is the exception, and so
    // is one of its Organizers (`venue:edit-listing`), who edits it with them.
    if (
      venue.status !== VenueStatus.available &&
      venue.mayorId !== requesterId &&
      !(
        requesterId &&
        (await AppointmentAccess.canOnVenue(
          id,
          requesterId,
          "venue:edit-listing",
        ))
      )
    )
      throw notFound("Venue");

    const { default: PassportSvc } =
      await import("../passport/passport.service");
    const [inclusions, [enriched], viewerHasVipAccess] = await Promise.all([
      Promise.resolve(VenueSvc.computeInclusions(venue)),
      PassportSvc.enrichWithOwnerBadge(
        [venue],
        ["mayor_verified", "city_badge"],
        "mayorId",
      ),
      requesterId
        ? PassportSvc.hasPerk(requesterId, "vip_lounge")
        : Promise.resolve(false),
    ]);

    return { ...enriched, inclusions, viewerHasVipAccess };
  }

  // Derives a displayable inclusions list from venue's structured arrays
  private static computeInclusions(venue: {
    amenities: string[];
    techAv: string[];
    staffing: string[];
  }) {
    const ICON_MAP: Record<string, string> = {
      // amenities
      "air conditioning": "ac_unit",
      parking: "local_parking",
      restrooms: "wc",
      "catering kitchen": "soup_kitchen",
      pool: "pool",
      bar: "local_bar",
      elevator: "elevator",
      wifi: "wifi",
      "garden lighting": "light_mode",
      "bridal suite": "king_bed",
      // techAv
      projector: "videocam",
      "sound system": "speaker",
      microphone: "mic",
      "bluetooth speaker": "bluetooth_audio",
      "led walls": "tv",
      "led screen": "monitor",
      "full av system": "settings_input_hdmi",
      "live stream setup": "live_tv",
      "outdoor screen": "outdoor_garden",
      // staffing
      security: "security",
      janitor: "cleaning_services",
      gardener: "yard",
      concierge: "support_agent",
      lifeguard: "pool",
      "event coordinator": "event",
      "front desk": "contact_support",
    };

    const items: { name: string; icon: string; desc: string }[] = [];

    const addItems = (arr: string[], category: string) => {
      for (const raw of arr) {
        const key = raw.toLowerCase();
        items.push({
          name: raw.charAt(0).toUpperCase() + raw.slice(1),
          icon: ICON_MAP[key] ?? "check_circle",
          desc: `${category} included`,
        });
      }
    };

    addItems(venue.amenities, "Amenity");
    addItems(venue.techAv, "Tech & AV");
    addItems(venue.staffing, "Staffing");

    return items;
  }

  // Venues whose service-area polygon covers `point`.
  static async getVenuesCoveringPoint(point: { lat: number; lng: number }) {
    // Keyed on nothing, because the point is not part of the query: the
    // expensive half is fetching every live venue with a boundary, and that
    // answer is the same for every caller. Caching per point instead would mint
    // an unbounded key set for a filter that runs in memory anyway.
    const candidates = await venueCache.cached(
      "boundaries:available",
      VENUE_TTL,
      () => VenueRepo.findAvailableVenuesWithBoundary(),
    );
    const asLngLat: LngLat = [point.lng, point.lat];

    return candidates.filter((venue) => {
      if (!venue.boundary) return false;
      return pointInPolygon(asLngLat, venue.boundary as unknown as LngLat[]);
    });
  }

  // Lightweight location of every other live venue (boundary or pin-only) —
  // used as a read-only reference layer so a host can see what they'd
  // overlap while drawing, instead of only finding out from the
  // assertNoOverlap rejection on submit, and see other venues generally.
  static async getReferenceBoundaries(excludeId?: string) {
    const venues = await venueCache.cached(
      `reference:${excludeId ?? "none"}`,
      VENUE_TTL,
      () => VenueRepo.findLiveVenuesForReference(excludeId),
    );
    return venues.map((v) => ({
      id: v.id,
      name: v.name,
      lat: v.lat,
      lng: v.lng,
      boundary: v.boundary,
      category: v.category,
      image: v.images[0]?.url ?? null,
    }));
  }

  static async getVenueByIdForMayor(id: string, mayorId: string) {
    // Mayor can see their own venues regardless of status
    // The owner is part of the key, not a filter applied after the fact: this
    // read returns a venue in any status, so a key that omitted the mayor would
    // let one owner's draft be served to another.
    const venue = await venueCache.cached(
      `byIdForMayor:${id}:${mayorId}`,
      VENUE_TTL,
      () => VenueRepo.findVenueByIdAndOwner(id, mayorId),
    );
    if (!venue) {
      throw new AppError("Venue not found or access denied", 404);
    }
    return venue;
  }

  static async updateVenue(params: {
    id: string;
    requesterId: string;
    requesterRole?: SystemRole;
    data: Partial<{
      name: string;
      description: string;
      category: VenueCategory;
      capacity: number;
      price: number;
      extraGuestRate: number;
      address: string;
      city: string;
      state?: string;
      district?: string;
      country: string;
      boundary: LngLat[];
      imgIds: string[];
      videoFileId: string | null;
      spaceType: string[];
      amenities: string[];
      techAv: string[];
      staffing: string[];
      policies: string[];
      status: VenueStatus;
      billingRate: BillingRate;
      cancellationPolicyId: string;

      facilities: string[];
      recommendedCapacity: number;
      seatingArrangements: string[];
      stageConfig: string;
      setupOptions: string[];
      operatingHours: Prisma.InputJsonValue;
      coverageArea: VenueCoverage | null;
      blockedDates: Date[];
      minBookingTime: number;
      depositRequirements: string;
      floorPlanUrls: string[];
      seatingLayoutUrls: string[];
      parkingInformation: string;
      accessibilityInformation: string;
      entranceInstructions: string;
      recommendedAssets: string[];
      recommendedServices: string[];
    }>;
  }) {
    const { id, requesterId, requesterRole, data } = params;

    const venue = await VenueRepo.findVenueById(id);
    if (!venue) throw notFound("Venue");

    const isAdmin = this.isAdminRole(requesterRole);
    if (!isAdmin && venue.mayorId !== requesterId) {
      // An Organizer with `venue:edit-listing` may change how the Venue is
      // described, never what it costs or what it is — see
      // ORGANIZER_EDITABLE_VENUE_FIELDS.
      if (
        !(await AppointmentAccess.canOnVenue(
          id,
          requesterId,
          "venue:edit-listing",
        ))
      ) {
        throw new AppError("Unauthorized", 403);
      }
      const refused = Object.keys(data).filter(
        (field) =>
          data[field as keyof typeof data] !== undefined &&
          !ORGANIZER_EDITABLE_VENUE_FIELDS.has(field),
      );
      if (refused.length > 0) {
        throw new AppError(
          `Unauthorized: only the Mayor can change ${refused.join(", ")}`,
          403,
        );
      }
    }

    if (data.price !== undefined && data.price < 0) {
      throw new AppError("Price cannot be negative", 400);
    }
    if (data.capacity !== undefined && data.capacity < 1) {
      throw new AppError("Capacity must be at least 1", 400);
    }
    if (data.imgIds && data.imgIds.length > 5) {
      throw new AppError("A maximum of 5 images is allowed", 400);
    }

    // Same rule as create: `available`/`rejected`/`archived` are
    // review-controlled and only reachable through the admin approve/reject
    // endpoints (or archiveVenue). A generic update can only move a venue
    // between `draft` and `pending` — a client-supplied `available` here
    // would otherwise let a host self-approve their own venue outright.
    const finalStatus =
      data.status === VenueStatus.draft || data.status === VenueStatus.pending
        ? data.status
        : venue.status;
    const resolvedBoundary =
      data.boundary ??
      (venue.boundary as unknown as LngLat[] | null) ??
      undefined;
    const boundaryChanged = data.boundary !== undefined;

    let centroid: { lat: number; lng: number } | undefined;

    if (finalStatus !== VenueStatus.draft) {
      // Checked when the address moves or a draft goes out - not on every
      // edit, so a live venue saved before this rule can still have its
      // description changed.
      const addressChanged = (
        ["address", "country", "state", "city", "district"] as const
      ).some(
        (k) => data[k] !== undefined && data[k] !== (venue[k] ?? undefined),
      );
      if (venue.status === VenueStatus.draft) {
        // A draft going out: everything it could be saved without (api#365, api#662).
        assertPublishableVenue({
          description: data.description ?? venue.description,
          category: data.category ?? venue.category,
          capacity: data.capacity ?? venue.capacity,
          price: data.price !== undefined ? data.price : venue.price,
          address: data.address ?? venue.address,
          country: data.country ?? venue.country,
          state: data.state ?? venue.state,
          city: data.city ?? venue.city,
          district: data.district ?? venue.district,
          imageCount: data.imgIds?.length ?? venue.images.length,
        });
      } else {
        if (
          data.status === VenueStatus.pending ||
          (data.price !== undefined &&
            data.status !== VenueStatus.archived &&
            data.status !== VenueStatus.rejected)
        ) {
          assertVenuePrice(
            finalStatus,
            data.price !== undefined ? data.price : venue.price,
          );
        }
        if (data.imgIds !== undefined && data.imgIds.length === 0) {
          // Only when this edit removes every image, so an older venue saved
          // without one can still be edited.
          throw new AppError(PUBLISH_NEEDS_IMAGE, 400);
        } else if (addressChanged) {
          assertPublishableAddress({
            address: data.address ?? venue.address,
            country: data.country ?? venue.country,
            state: data.state ?? venue.state,
            city: data.city ?? venue.city,
            district: data.district ?? venue.district,
          });
        }
      }
      if (resolvedBoundary) {
        const validationError = validatePolygon(resolvedBoundary);
        if (validationError) throw new AppError(validationError, 400);

        // Only worth re-checking when the shape itself moved, or when a draft
        // with no prior overlap check is being published for the first time.
        if (boundaryChanged || venue.status === VenueStatus.draft) {
          await this.assertNoOverlap(resolvedBoundary, id);
        }
        if (boundaryChanged) centroid = polygonCentroid(resolvedBoundary);
      }
    }

    const {
      boundary,
      status: _rawStatus,
      recommendedAssets,
      recommendedServices,
      ...rest
    } = data;
    return VenueRepo.updateVenue(id, {
      ...rest,
      ...(data.videoFileId !== undefined && {
        videoFileId: await FileSvc.listingVideo(requesterId, data.videoFileId),
      }),
      ...(data.staffing !== undefined && {
        staffing: sanitizeVenueStaffing(data.staffing),
      }),
      ...(data.policies !== undefined && {
        policies: sanitizeVenuePolicies(data.policies),
      }),
      // Never the raw `data.status` — always the clamped value, so a
      // client-requested `available`/`rejected`/`archived` can't slip
      // through this spread even though it was validated out above.
      ...(data.status !== undefined && { status: finalStatus }),
      ...(boundary !== undefined && {
        boundary: boundary as unknown as Prisma.InputJsonValue,
        lat: centroid?.lat,
        lng: centroid?.lng,
      }),
      ...(recommendedAssets !== undefined && {
        recommendedAssets: {
          set: recommendedAssets.map((id) => ({ id })),
        },
      }),
      ...(recommendedServices !== undefined && {
        recommendedServices: {
          set: recommendedServices.map((id) => ({ id })),
        },
      }),
    });
  }

  /**
   * The venue's mayor, one of its Organizers (`venue:calendar`), or an Event
   * Foxer with an approved `VenueEventFoxerAffiliation` granting
   * `calendar:block`, may add/remove a blocked date. Deliberately not a full
   * `updateVenue` — this is the one slice of the venue an affiliate may
   * touch; everything else (listing, pricing, packages) stays mayor-only.
   */
  private static async assertCanBlockCalendar(
    venueId: string,
    requesterId: string,
  ) {
    const venue = await VenueRepo.findVenueById(venueId);
    if (!venue) throw notFound("Venue");
    if (
      await AppointmentAccess.canOnVenue(venueId, requesterId, "venue:calendar")
    ) {
      return;
    }

    const { default: VenueAffiliationSvc } =
      await import("../venue-affiliation/venue-affiliation.service");
    const affiliation =
      await VenueAffiliationSvc.getApprovedAffiliationWithPermission(
        venueId,
        requesterId,
        "calendar:block",
      );
    if (!affiliation) {
      throw new AppError(
        "Unauthorized: you do not have calendar access to this venue",
        403,
      );
    }
  }

  /**
   * Unavailable days for a venue within [start, end) — manually blocked days
   * unioned with every day covered by a live booking's date range. Public:
   * a citizen needs this before logging in to know what they can even pick,
   * same as the venue listing itself.
   *
   * `blockedDates` is returned as its own list alongside the union
   * (`dates`) so the venue Foxer's dashboard can tell "I blocked this" (safe
   * to unblock) apart from "a citizen booked this" (not theirs to touch)
   * without a second round trip.
   */
  static async getUnavailableDates(
    venueId: string,
    start: Date,
    end: Date,
  ): Promise<{ dates: string[]; blockedDates: string[] }> {
    const { blockedDates, bookedRanges, operatingHours } =
      await VenueRepo.getUnavailability(venueId, start, end);

    const days = new Set<string>();
    const blockedDays = new Set<string>();
    const addDay = (d: Date, set: Set<string>) => {
      if (d >= start && d < end) set.add(d.toISOString().slice(0, 10));
    };

    for (const d of blockedDates) {
      addDay(d, days);
      addDay(d, blockedDays);
    }
    // Days of the week the venue is closed (api#549): unavailable, but not
    // something the Mayor blocked by hand, so not in `blockedDates`.
    for (const key of closedDayKeys(
      closedWeekdays(operatingHours),
      start,
      end,
    )) {
      days.add(key);
    }
    for (const range of bookedRanges) {
      const cursor = new Date(Math.max(range.start.getTime(), start.getTime()));
      cursor.setUTCHours(0, 0, 0, 0);
      const rangeEnd = new Date(Math.min(range.end.getTime(), end.getTime()));
      while (cursor < rangeEnd) {
        addDay(cursor, days);
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    }

    return { dates: [...days].sort(), blockedDates: [...blockedDays].sort() };
  }

  static async addBlockedDate(params: {
    venueId: string;
    requesterId: string;
    date: Date;
  }) {
    return this.addBlockedDates({ ...params, dates: [params.date] });
  }

  /** Blocks every day in `dates` (one day, or a range expanded to days). */
  static async addBlockedDates(params: {
    venueId: string;
    requesterId: string;
    dates: Date[];
  }) {
    const { venueId, requesterId, dates } = params;
    await this.assertCanBlockCalendar(venueId, requesterId);
    const venue = await VenueRepo.addBlockedDates(venueId, dates);
    if (!venue) throw notFound("Venue");
    // A block is allowed even over a booked day (a Mayor refused a day off is
    // worse than an event that needs a swap); the Event Foxer is told instead.
    await import("../event-transaction/event-conflict.service")
      .then(async ({ default: ConflictSvc }) => {
        for (const date of dates)
          await ConflictSvc.notifyDayBlocked(venueId, date);
      })
      .catch((err) =>
        console.error(`Conflict alert failed for venue ${venueId}`, err),
      );
    return venue;
  }

  static async removeBlockedDate(params: {
    venueId: string;
    requesterId: string;
    date: Date;
  }) {
    return this.removeBlockedDates({ ...params, dates: [params.date] });
  }

  /** Unblocks every day in `dates`. */
  static async removeBlockedDates(params: {
    venueId: string;
    requesterId: string;
    dates: Date[];
  }) {
    const { venueId, requesterId, dates } = params;
    await this.assertCanBlockCalendar(venueId, requesterId);
    const venue = await VenueRepo.removeBlockedDates(venueId, dates);
    if (!venue) throw notFound("Venue");
    return venue;
  }

  /**
   * Deleting an account deletes its venues. A venue in a package, a booking or
   * a guest's stamp can't be deleted (api#482): say so plainly, before
   * anything is touched, instead of failing halfway on a foreign key.
   */
  static async assertOwnerDeletable(userId: string) {
    const uses = await VenueRepo.countVenueUsesByMayor(userId);
    if (uses.packages + uses.bookings + uses.stamps > 0) {
      throw new AppError(
        "This account owns venues that are part of packages, bookings or guests' passport stamps, so it can't be deleted. Remove the venues from packages, or contact support.",
        409,
        "VENUE_IN_USE",
      );
    }
  }

  static async deleteVenue(params: {
    id: string;
    requesterId: string;
    requesterRole?: SystemRole;
  }) {
    const { id, requesterId, requesterRole } = params;
    const venue = await VenueRepo.findVenueById(id);
    if (!venue) throw notFound("Venue");

    const isAdmin = this.isAdminRole(requesterRole);
    if (!isAdmin && venue.mayorId !== requesterId) {
      throw new AppError("Unauthorized", 403);
    }

    return VenueRepo.archiveVenue(id);
  }

  /**
   * Every venue, for the admin console. No ownership filter is applied here:
   * the route is already gated on `queue:read`.
   *
   * Pass-through. It exists so controllers reach the data layer through a
   * service, which `tools/validate-architecture.mjs` enforces.
   */
  static async findAllVenuesAdmin(filters?: {
    mayorId?: string;
    hostId?: string;
    status?: VenueStatus;
  }) {
    return venueCache.cached(
      `admin:${fingerprint(filters ?? {})}`,
      VENUE_TTL,
      () => VenueRepo.findAllVenuesAdmin(filters),
    );
  }
}
