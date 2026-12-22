import { prisma } from "../../utils/prisma";
import { venueCache } from "../../utils/cache-namespaces";
import { LISTING_VIDEO } from "../../utils/listing-images";
import {
  VenueStatus,
  BillingRate,
  VenueCategory,
  VenueCoverage,
  Prisma,
} from "@prisma/client";
import { RESERVING_TRANSACTION_STATUSES } from "../availability/availability.types";

// Venues in these statuses hold their service area; drafts haven't committed
// to a boundary yet and archived/rejected ones are dead, so neither blocks
// an overlap check or shows up in a "near me" search.
const LIVE_STATUSES: VenueStatus[] = [
  VenueStatus.pending,
  VenueStatus.available,
];

const mayorSelect = {
  select: { id: true, name: true, imgId: true },
} as const;

export default class VenueRepo {
  /**
   * Retires the cached venue reads, the same shape `BookingRepo` uses.
   *
   * Wrapped around every write here rather than called from the services,
   * because a write that forgets is a mayor looking at a venue they have just
   * edited and seeing the old one. `AdminRepo` retires the same namespace when
   * it approves or rejects.
   */
  private static async retiring<T>(write: Promise<T>): Promise<T> {
    const result = await write;
    await venueCache.invalidateAll();
    return result;
  }

  static async createVenue(data: {
    mayorId: string;
    name: string;
    description: string;
    // A free-text column: "" on a draft that has no category yet (api#365).
    category: VenueCategory | "";
    capacity: number;
    address: string;
    city: string;
    state?: string;
    district?: string;
    country: string;
    lat?: number;
    lng?: number;
    boundary?: Prisma.InputJsonValue;
    imgIds: string[];
    videoFileId?: string | null;
    spaceType: string[];
    amenities: string[];
    techAv: string[];
    staffing: string[];
    policies: string[];
    status?: VenueStatus;
    price: number;
    extraGuestRate?: number;
    billingRate: BillingRate;
    cancellationPolicyId?: string;

    facilities: string[];
    recommendedCapacity?: number;
    seatingArrangements: string[];
    stageConfig?: string;
    setupOptions: string[];
    operatingHours?: Prisma.InputJsonValue;
    coverageArea?: VenueCoverage | null;
    blockedDates: Date[];
    minBookingTime?: number;
    depositRequirements?: string;
    floorPlanUrls: string[];
    seatingLayoutUrls: string[];
    parkingInformation?: string;
    accessibilityInformation?: string;
    entranceInstructions?: string;
    recommendedAssets?: Prisma.VenueCreateInput["recommendedAssets"];
    recommendedServices?: Prisma.VenueCreateInput["recommendedServices"];
  }) {
    const { imgIds, ...venueScalars } = data;
    return this.retiring(
      prisma.venue.create({
        data: {
          ...venueScalars,
          ...(imgIds &&
            imgIds.length > 0 && {
              images: { connect: imgIds.map((id) => ({ id })) },
            }),
        },
        include: {
          mayor: mayorSelect,
          images: true,
          video: LISTING_VIDEO,
          packages: true,
          recommendedAssets: true,
          recommendedServices: true,
          cancellationPolicy: {
            include: { rules: { orderBy: { hoursBeforeEvent: "desc" } } },
          },
        },
      }),
    );
  }

  static async findVenueById(id: string) {
    return prisma.venue.findUnique({
      where: { id },
      include: {
        images: true,
        video: LISTING_VIDEO,
        mayor: {
          select: {
            id: true,
            name: true,
            imgId: true,
            // The venue page's "Listed by" card shows it (BUG-27).
            bio: true,
          },
        },
        packages: true,
        cancellationPolicy: {
          include: { rules: { orderBy: { hoursBeforeEvent: "desc" } } },
        },
        recommendedAssets: {
          include: { images: true },
        },
        recommendedServices: {
          include: { images: true },
        },
      },
    });
  }

  // NOTE: `hostId` is accepted as a deprecated alias for `mayorId` so the frontend's
  // existing `?hostId=` query param keeps working unmodified during the transition
  // (Venues are created by Mayors, not Hosts — `hostId` was a naming holdover. See
  // CONTEXT.md "Mayor"). Remove the alias once the frontend is updated to send `mayorId`.
  static async findAllVenues(filters?: {
    mayorId?: string;
    hostId?: string;
    status?: VenueStatus;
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
    const mayorId = filters?.mayorId ?? filters?.hostId;
    const page = filters?.page ?? 1;
    const limit = filters?.limit ?? 50;
    const skip = (page - 1) * limit;
    const lightweight = filters?.lightweight ?? false;

    const hasBounds =
      filters?.north != null &&
      filters?.south != null &&
      filters?.east != null &&
      filters?.west != null &&
      !isNaN(filters.north) &&
      !isNaN(filters.south) &&
      !isNaN(filters.east) &&
      !isNaN(filters.west);

    const where: Prisma.VenueWhereInput = {
      ...(mayorId ? { mayorId } : {}),
      ...(filters?.category ? { category: filters.category } : {}),
      ...(filters?.search
        ? {
            OR: [
              { name: { contains: filters.search, mode: "insensitive" } },
              { address: { contains: filters.search, mode: "insensitive" } },
              { city: { contains: filters.search, mode: "insensitive" } },
              { state: { contains: filters.search, mode: "insensitive" } },
              { country: { contains: filters.search, mode: "insensitive" } },
            ],
          }
        : {}),
      ...(mayorId
        ? filters?.status
          ? { status: filters.status }
          : {}
        : { status: filters?.status ?? VenueStatus.available }),
      ...(hasBounds
        ? {
            lat: { gte: filters!.south, lte: filters!.north },
            lng: { gte: filters!.west, lte: filters!.east },
          }
        : {}),
    };

    const queryArgs: Prisma.VenueFindManyArgs = {
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: limit,
    };

    if (lightweight) {
      queryArgs.select = {
        id: true,
        name: true,
        lat: true,
        lng: true,
        boundary: true,
        category: true,
        price: true,
        images: {
          take: 1,
          select: { id: true, url: true },
        },
      };
    } else {
      queryArgs.include = {
        mayor: mayorSelect,
        images: true,
        video: LISTING_VIDEO,
        packages: true,
        cancellationPolicy: {
          include: { rules: { orderBy: { hoursBeforeEvent: "desc" } } },
        },
      };
    }

    const [venues, total] = await Promise.all([
      prisma.venue.findMany(queryArgs),
      prisma.venue.count({ where }),
    ]);

    return { venues, total };
  }

  static async findAllVenuesAdmin(filters?: {
    mayorId?: string;
    hostId?: string;
    status?: VenueStatus;
  }) {
    const mayorId = filters?.mayorId ?? filters?.hostId;
    return prisma.venue.findMany({
      where: {
        ...(mayorId ? { mayorId } : {}),
        ...(filters?.status ? { status: filters.status } : {}),
      },
      orderBy: { createdAt: "desc" },
      include: { mayor: mayorSelect, images: true, video: LISTING_VIDEO },
    });
  }

  static async findVenueByIdAndOwner(id: string, mayorId: string) {
    return prisma.venue.findFirst({
      where: { id: String(id), mayorId: String(mayorId) },
      include: {
        mayor: mayorSelect,
        images: true,
        video: LISTING_VIDEO,
        packages: true,
        cancellationPolicy: {
          include: { rules: { orderBy: { hoursBeforeEvent: "desc" } } },
        },
        recommendedAssets: {
          include: { images: true },
        },
        recommendedServices: {
          include: { images: true },
        },
      },
    });
  }

  static async findVenueByIdForAdmin(id: string) {
    return this.findVenueById(id);
  }

  static async updateVenue(
    id: string,
    data: Partial<{
      name: string;
      description: string;
      category: VenueCategory;
      capacity: number;
      price: number;
      address: string;
      city: string;
      state?: string;
      district?: string;
      country: string;
      lat: number;
      lng: number;
      boundary: Prisma.InputJsonValue;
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
      operatingHours: Prisma.InputJsonValue;
      coverageArea: VenueCoverage | null;
    }>,
  ) {
    const { imgIds, ...rest } = data;
    return this.retiring(
      prisma.venue.update({
        where: { id: String(id) },
        data: {
          ...rest,
          ...(imgIds !== undefined && {
            images: { set: imgIds.map((fid) => ({ id: fid })) },
          }),
        },
        include: {
          mayor: mayorSelect,
          images: true,
          video: LISTING_VIDEO,
          packages: true,
          recommendedAssets: true,
          recommendedServices: true,
          cancellationPolicy: {
            include: { rules: { orderBy: { hoursBeforeEvent: "desc" } } },
          },
        },
      }),
    );
  }

  /**
   * Adds one date to `blockedDates`, atomically and idempotently.
   *
   * A read-then-write (`findVenueById` → `updateVenue({ blockedDates })`)
   * would lose an affiliate's block if two people block different dates on
   * the same venue at the same time — the second write's array wouldn't
   * contain the first's addition yet. This does the append inside the
   * `UPDATE` itself, so Postgres's per-row write lock serializes concurrent
   * calls instead of one silently overwriting the other. `DISTINCT` makes a
   * duplicate block a no-op rather than growing the array.
   */
  static async addBlockedDate(venueId: string, date: Date) {
    return this.addBlockedDates(venueId, [date]);
  }

  /** `addBlockedDate` for several days at once (a blocked range), in the same
   * single atomic `UPDATE`. */
  static async addBlockedDates(venueId: string, dates: Date[]) {
    return this.retiring(
      prisma.$queryRaw<
        { id: string; blockedDates: Date[] }[]
      >`UPDATE venues SET "blockedDates" = (SELECT ARRAY(SELECT DISTINCT unnest("blockedDates" || ${dates}::timestamp[]) ORDER BY 1)), "updatedAt" = now() WHERE id = ${venueId} RETURNING id, "blockedDates"`.then(
        (rows) => rows[0] ?? null,
      ),
    );
  }

  /** Same atomicity rationale as addBlockedDate. array_remove is a no-op if
   * the date isn't present, so unblocking an already-unblocked date is safe. */
  static async removeBlockedDate(venueId: string, date: Date) {
    return this.removeBlockedDates(venueId, [date]);
  }

  /** `removeBlockedDate` for several days at once (unblocking a range). */
  static async removeBlockedDates(venueId: string, dates: Date[]) {
    return this.retiring(
      prisma.$queryRaw<
        { id: string; blockedDates: Date[] }[]
      >`UPDATE venues SET "blockedDates" = ARRAY(SELECT d FROM unnest("blockedDates") AS d WHERE d <> ALL(${dates}::timestamp[]) ORDER BY 1), "updatedAt" = now() WHERE id = ${venueId} RETURNING id, "blockedDates"`.then(
        (rows) => rows[0] ?? null,
      ),
    );
  }

  /**
   * Raw ingredients for a venue's unavailability calendar within a window —
   * manually blocked days, plus every live booking's date range. Left
   * unexpanded (ranges, not individual days) and unmerged with `blockedDates`
   * on purpose: turning a range into a list of days, and deciding what counts
   * as "unavailable," is a display/business decision for `VenueSvc`, not a
   * data-access one.
   */
  static async getUnavailability(venueId: string, start: Date, end: Date) {
    const [venue, transactions] = await Promise.all([
      prisma.venue.findUnique({
        where: { id: venueId },
        select: { blockedDates: true, operatingHours: true },
      }),
      prisma.eventVenueTransaction.findMany({
        where: {
          venueId,
          status: { in: [...RESERVING_TRANSACTION_STATUSES] },
          event: { startAt: { lt: end }, endAt: { gt: start } },
        },
        select: { event: { select: { startAt: true, endAt: true } } },
      }),
    ]);
    return {
      blockedDates: venue?.blockedDates ?? [],
      operatingHours: venue?.operatingHours ?? null,
      bookedRanges: transactions.map((t) => ({
        start: t.event.startAt,
        end: t.event.endAt,
      })),
    };
  }

  /**
   * What still points at this Mayor's venues. None of it lets a venue be
   * deleted (api#482), so neither can the account that would cascade to them.
   */
  static async countVenueUsesByMayor(mayorId: string) {
    const venue = { mayorId: String(mayorId) };
    const [packages, bookings, stamps] = await Promise.all([
      prisma.eventTemplateVenue.count({ where: { venue } }),
      prisma.eventVenueTransaction.count({ where: { venue } }),
      prisma.passportStamp.count({ where: { venue } }),
    ]);
    return { packages, bookings, stamps };
  }

  static async archiveVenue(id: string) {
    return this.retiring(
      prisma.venue.update({
        where: { id: String(id) },
        data: { status: VenueStatus.archived },
      }),
    );
  }

  // Every live (pending or available) venue with a boundary — candidates for
  // an overlap check. `excludeId` skips the venue being updated so it
  // doesn't conflict with itself. No SQL prefilter: a polygon's extent isn't
  // a single indexable point, so this fetches all live venues and leaves the
  // exact intersection test to the caller. Fine at today's venue counts;
  // revisit (e.g. a stored bounding box, or PostGIS) if that stops being true.
  static async findLiveVenuesWithBoundary(excludeId?: string) {
    return prisma.venue.findMany({
      where: {
        status: { in: LIVE_STATUSES },
        boundary: { not: Prisma.JsonNull },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: { id: true, name: true, boundary: true },
    });
  }

  // Every live venue with a location, boundary or pin-only — for display as
  // a reference layer (e.g. "here's everywhere else already claimed" while
  // drawing a new one). Broader than findLiveVenuesWithBoundary, which is
  // boundary-only because it feeds the overlap *check* — a bare pin can't
  // geometrically overlap anything, but a host still benefits from seeing it.
  static async findLiveVenuesForReference(excludeId?: string) {
    return prisma.venue.findMany({
      where: {
        status: { in: LIVE_STATUSES },
        lat: { not: null },
        lng: { not: null },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: {
        id: true,
        name: true,
        lat: true,
        lng: true,
        boundary: true,
        category: true,
        images: { take: 1, select: { url: true } },
      },
    });
  }

  // Available venues with a boundary — candidates for "which venues cover
  // this point" search. Same full-fetch-then-filter approach as above.
  static async findAvailableVenuesWithBoundary() {
    return prisma.venue.findMany({
      where: {
        status: VenueStatus.available,
        boundary: { not: Prisma.JsonNull },
      },
      include: { mayor: mayorSelect, images: true },
    });
  }
}
