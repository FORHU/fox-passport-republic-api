import { PUBLIC_PLACE_SELECT } from "../place/place-view";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { eventTemplateCache } from "../../utils/cache-namespaces";
import {
  Prisma,
  EventCategory,
  EventTemplateStatus,
  AssetCategory,
  ServiceCategory,
  VenueCategory,
  AssetStatus,
  ServiceStatus,
  VenueStatus,
  BookingStatus,
  TransactionStatus,
  type PackageBilling,
} from "@prisma/client";
import { toEnum } from "../../utils/enums";
import { cityNeedle, eventCategoriesMatching } from "../../utils/search-terms";
import { LISTING_VIDEO } from "../../utils/listing-images";

/** A package line's answer and price, with the Supplier who gives it. */
export interface LineSupplier {
  templateId: string;
  matched: boolean;
  matchRequestStatus: string;
  agreedPrice: Prisma.Decimal;
  currency: string;
  supplierId: string | null;
}

const LINE_SUPPLIER_SELECT = {
  templateId: true,
  matched: true,
  matchRequestStatus: true,
  agreedPrice: true,
  currency: true,
} as const;

const pickLine = (r: Omit<LineSupplier, "supplierId">) => ({
  templateId: r.templateId,
  matched: r.matched,
  matchRequestStatus: r.matchRequestStatus,
  agreedPrice: r.agreedPrice,
  currency: r.currency,
});

/**
 * Template update payload. `imgIds` is not a column — callers pass image IDs
 * and this repository translates them into a relation `set`.
 */
type UpdateTemplateData = Omit<
  Prisma.EventTemplateUncheckedUpdateInput,
  "images"
> & {
  imgIds?: string[];
};

/**
 * Extra match columns (constraint, requested provider, request status, ...)
 * merged into a template-item row when an EventFoxer requests a match.
 */
type MatchData = Record<string, string | number | boolean | Date | null>;

/**
 * Who supplies a package's gear or service, for the Citizen's event page
 * (app#466): name and username only, as public Foxer profiles show them.
 */
const ITEM_PROVIDER = {
  owner: { select: { id: true, name: true, username: true } },
} as const;

/**
 * A listing's rejection reason is for its own Supplier and admins (D6), never
 * for whoever reads a package that holds the listing.
 */
const NO_REJECTION_REASON = { rejectionReason: true } as const;

/** What an event card shows: the public browse and the Home map (api#871). */
const PUBLIC_TEMPLATE_LITE_SELECT = {
  id: true,
  name: true,
  category: true,
  targetCity: true,
  targetState: true,
  targetCountry: true,
  lat: true,
  lng: true,
  images: { take: 1, select: { url: true } },
  // Per day or per event (api#858): cards show it beside the price.
  billing: true,
  eventPrice: true,
  // Every item, with what the price breakdown needs (#264 T6): the
  // card's price is the whole Event's, not the first venue's alone.
  // The venue's `city` is still selected for the card's location.
  templateAssets: {
    select: {
      id: true,
      quantity: true,
      asset: {
        select: {
          id: true,
          price: true,
          // Flat-rate gear is priced once, whatever the quantity (api#859).
          billingRate: true,
          category: true,
          ownerId: true,
        },
      },
    },
  },
  templateServices: {
    select: {
      id: true,
      service: {
        select: {
          id: true,
          price: true,
          category: true,
          ownerId: true,
        },
      },
    },
  },
  templateVenues: {
    select: {
      id: true,
      venue: {
        select: {
          id: true,
          // Cards name the venue with its city (api#511). Never the
          // street address.
          name: true,
          city: true,
          price: true,
          category: true,
          mayorId: true,
        },
      },
    },
  },
  place: { select: PUBLIC_PLACE_SELECT },
  owner: { select: { id: true, name: true, commissionPct: true } },
} satisfies Prisma.EventTemplateSelect;

export default class EventTemplateRepo {
  /**
   * Retires the cached template reads.
   *
   * Every write here is wrapped, not just the ones touching `eventTemplate`:
   * attaching an asset, a service or a venue changes the price the listing
   * quotes, because that price is computed from the attached items rather than
   * stored.
   */
  private static async retiring<T>(write: Promise<T>): Promise<T> {
    const result = await write;
    await eventTemplateCache.invalidateAll();
    return result;
  }

  // CREATE
  static async createTemplate(data: {
    ownerId: string;
    name: string;
    description: string;
    category: EventCategory;
    isPublic?: boolean;
    imgIds?: string[];
    videoFileId?: string | null;
    maxAttendees?: number;
    billing?: PackageBilling;
    eventPrice?: number | null;
    priorityOpenAt?: Date | null;
    publicOpenAt?: Date | null;
  }) {
    const { imgIds, ...rest } = data;
    return this.retiring(
      prisma.eventTemplate.create({
        data: {
          ...rest,
          images: imgIds
            ? { connect: imgIds.map((id) => ({ id })) }
            : undefined,
        },
        include: {
          owner: {
            select: { id: true, name: true, commissionPct: true },
          },
          images: true,
          video: LISTING_VIDEO,
        },
      }),
    );
  }

  // FIND ALL
  static async findAllTemplates(filters?: {
    ownerId?: string;
    isPublic?: boolean;
    status?: EventTemplateStatus;
    category?: string;
    city?: string;
    targetCity?: string;
    page?: number;
    limit?: number;
  }) {
    const page = filters?.page ?? 1;
    const limit = filters?.limit ?? 50;
    const skip = (page - 1) * limit;

    const category = toEnum(EventCategory, filters?.category);

    const where = {
      ...(filters?.ownerId && { ownerId: filters.ownerId }),
      ...(filters?.isPublic !== undefined && { isPublic: filters.isPublic }),
      ...(filters?.status && { status: filters.status }),
      ...(category && { category }),
      ...((filters?.city || filters?.targetCity) && {
        targetCity: {
          contains: (filters.city ?? filters.targetCity) as string,
          mode: "insensitive" as const,
        },
      }),
    };

    // `Promise.all`, not `$transaction`: a list and its count need no
    // transactional isolation, and demanding one means waiting for a free
    // connection to *start* a transaction — which is what times out under a
    // burst with "Unable to start a transaction in the given time". The count
    // can now shift by one against a concurrent insert; a 500 on a browse page
    // is the worse trade.
    const [templates, total] = await Promise.all([
      prisma.eventTemplate.findMany({
        where,
        include: {
          owner: {
            select: { id: true, name: true, commissionPct: true },
          },
          templateAssets: {
            include: { asset: { include: { images: { take: 1 } } } },
          },
          templateServices: {
            include: { service: { include: { images: { take: 1 } } } },
          },
          templateVenues: {
            include: { venue: { include: { images: { take: 1 } } } },
          },
          place: { select: PUBLIC_PLACE_SELECT },
          images: true,
          video: LISTING_VIDEO,
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.eventTemplate.count({ where }),
    ]);

    return { templates, total };
  }

  // Public browse for the search page — supports category / targetCity / isPublic.
  // maxPrice is applied post-query in the service (needs server-computed totalAmount).
  static buildPublicTemplateWhere(filters: {
    category?: string;
    targetCity?: string;
    city?: string;
    q?: string;
  }) {
    const category = toEnum(EventCategory, filters.category);
    // `city` and `targetCity` were accepted and then never applied, so a
    // city-scoped browse returned every template. Match the template's own
    // target city or the city of a venue it uses.
    const city = cityNeedle(filters.targetCity ?? filters.city);
    const inCity = (c: string) => [
      { targetCity: { contains: c, mode: "insensitive" as const } },
      {
        templateVenues: {
          some: {
            venue: { city: { contains: c, mode: "insensitive" as const } },
          },
        },
      },
    ];

    // The search box sent `q` here and it was ignored, so the event list
    // never narrowed. Match a name, a city or a kind of event.
    const term = filters.q?.trim();
    const termCity = cityNeedle(term);
    const termCategories = eventCategoriesMatching(term);
    const searchOr = term
      ? [
          { name: { contains: term, mode: "insensitive" as const } },
          { owner: { name: { contains: term, mode: "insensitive" as const } } },
          ...(termCity ? inCity(termCity) : []),
          ...(termCategories.length > 0
            ? [{ category: { in: termCategories } }]
            : []),
        ]
      : [];

    const anyOf = [
      ...(city ? [{ OR: inCity(city) }] : []),
      ...(searchOr.length > 0 ? [{ OR: searchOr }] : []),
    ];
    return {
      isPublic: true,
      status: EventTemplateStatus.published,
      ...(category && { category }),
      ...(anyOf.length > 0 && { AND: anyOf }),
    };
  }

  static async findPublicTemplatesLite(filters: {
    category?: string;
    targetCity?: string;
    city?: string;
    isPublic?: boolean;
    maxPrice?: number;
    q?: string;
    page?: number;
    limit: number;
  }) {
    const page = filters.page ?? 1;
    const limit = filters.limit;
    const skip = (page - 1) * limit;

    const where = this.buildPublicTemplateWhere(filters);

    const [templates, total] = await Promise.all([
      prisma.eventTemplate.findMany({
        where,
        select: PUBLIC_TEMPLATE_LITE_SELECT,
        skip,
        take: limit,
        orderBy: { createdAt: "desc" },
      }),
      prisma.eventTemplate.count({ where }),
    ]);

    return { templates, total };
  }

  /** Public templates pinned inside a box, newest first (the Home map, api#871). */
  static async findPublicTemplatesInBox(box: {
    north: number;
    south: number;
    east: number;
    west: number;
    limit: number;
  }) {
    return prisma.eventTemplate.findMany({
      where: {
        isPublic: true,
        status: EventTemplateStatus.published,
        lat: { gte: box.south, lte: box.north },
        lng: { gte: box.west, lte: box.east },
      },
      select: PUBLIC_TEMPLATE_LITE_SELECT,
      orderBy: { createdAt: "desc" },
      take: box.limit,
    });
  }

  // FIND BY ID
  /**
   * The public template a booking is built from, with each item's owner - the
   * provider ids the per-partner escrow transactions are written against.
   *
   * `isPublic` is part of the lookup rather than a check afterwards, so an
   * unapproved template is a miss and not a leak. Moved out of
   * `booking.controller.ts` unchanged; it is the only read there that was not
   * about bookings at all.
   */
  static async findPublicTemplateWithItemOwners(id: string) {
    return prisma.eventTemplate.findUnique({
      where: { id, isPublic: true, status: EventTemplateStatus.published },
      include: {
        // The EventFoxer's rate prices the booking (#264 T8).
        owner: { select: { id: true, commissionPct: true } },
        templateAssets: { include: { asset: { include: { owner: true } } } },
        templateServices: {
          include: { service: { include: { owner: true } } },
        },
        templateVenues: { include: { venue: { include: { mayor: true } } } },
        place: { select: PUBLIC_PLACE_SELECT },
      },
    });
  }

  /**
   * The newest published templates, for the recommendation strip. One image
   * each - the strip renders a single thumbnail.
   *
   * Moved verbatim out of `event-template.controller.ts`.
   */
  static async findRecommendations(take: number) {
    return prisma.eventTemplate.findMany({
      where: { isPublic: true, status: EventTemplateStatus.published },
      orderBy: { createdAt: "desc" },
      take,
      include: {
        images: { take: 1, select: { url: true } },
      },
    });
  }

  /**
   * Names for a package's History: who acted, and which item an entry is
   * about. One query per kind; an id that no longer resolves (a deleted item
   * or account) is simply absent.
   */
  static async historyNames(ids: {
    userIds: string[];
    assetIds: string[];
    serviceIds: string[];
    venueIds: string[];
  }) {
    const unique = (list: string[]) => [...new Set(list)];
    const byId = { select: { id: true, name: true } } as const;
    const [users, assets, services, venues] = await Promise.all([
      prisma.user.findMany({
        where: { id: { in: unique(ids.userIds) } },
        ...byId,
      }),
      prisma.asset.findMany({
        where: { id: { in: unique(ids.assetIds) } },
        ...byId,
      }),
      prisma.service.findMany({
        where: { id: { in: unique(ids.serviceIds) } },
        ...byId,
      }),
      prisma.venue.findMany({
        where: { id: { in: unique(ids.venueIds) } },
        ...byId,
      }),
    ]);
    const toMap = (rows: { id: string; name: string | null }[]) =>
      new Map(rows.map((r) => [r.id, r.name ?? ""]));
    return {
      users: toMap(users),
      items: toMap([...assets, ...services, ...venues]),
    };
  }

  /**
   * The bookings a Supplier still owes on one package line (D5): their
   * included, live row for that listing on an event booked from this
   * package, on a booking not cancelled, completed or disputed. Unpaid and
   * paid alike; earliest first, one entry per booking.
   */
  static async findOpenBookingsForLine(line: {
    templateId: string;
    providerId: string;
    type: "asset" | "service" | "venue";
    itemId: string;
  }) {
    const where = {
      providerId: line.providerId,
      included: true,
      status: {
        in: [
          TransactionStatus.pending,
          TransactionStatus.pending_provider_confirmation,
          TransactionStatus.approved,
        ],
      },
      event: { templateId: line.templateId },
      booking: {
        status: {
          in: [
            BookingStatus.pending,
            BookingStatus.confirmed,
            BookingStatus.active,
          ],
        },
      },
    };
    const select = {
      bookingId: true,
      eventId: true,
      event: { select: { startAt: true } },
      booking: { select: { status: true } },
    } as const;
    const rows =
      line.type === "asset"
        ? await prisma.eventAssetTransaction.findMany({
            where: { ...where, assetId: line.itemId },
            select,
          })
        : line.type === "service"
          ? await prisma.eventServiceTransaction.findMany({
              where: { ...where, serviceId: line.itemId },
              select,
            })
          : await prisma.eventVenueTransaction.findMany({
              where: { ...where, venueId: line.itemId },
              select,
            });
    const byBooking = new Map<
      string,
      { bookingId: string; eventId: string; startAt: Date; paid: boolean }
    >();
    for (const r of rows) {
      if (!r.bookingId || byBooking.has(r.bookingId)) continue;
      byBooking.set(r.bookingId, {
        bookingId: r.bookingId,
        eventId: r.eventId,
        startAt: r.event.startAt,
        paid: r.booking?.status !== BookingStatus.pending,
      });
    }
    return [...byBooking.values()].sort(
      (a, b) => a.startAt.getTime() - b.startAt.getTime(),
    );
  }

  // `tx`: inside a transaction that created this template, only that
  // transaction's client can see it (the match flow, api#465).
  static async findTemplateById(id: string, tx: AppTransactionClient = prisma) {
    return tx.eventTemplate.findUnique({
      where: { id },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            commissionPct: true,
            // The host card's "Verified" badge (app#382) — display only.
            identityVerifiedAt: true,
          },
        },
        templateAssets: {
          include: {
            asset: { include: ITEM_PROVIDER, omit: NO_REJECTION_REASON },
          },
        },
        templateServices: {
          include: {
            service: { include: ITEM_PROVIDER, omit: NO_REJECTION_REASON },
          },
        },
        templateVenues: {
          include: { venue: { omit: NO_REJECTION_REASON } },
        },
        place: { select: PUBLIC_PLACE_SELECT },
        images: true,
        video: LISTING_VIDEO,
      },
    });
  }

  // UPDATE
  static async updateTemplate(id: string, data: UpdateTemplateData) {
    const { imgIds, ...rest } = data;
    return this.retiring(
      prisma.eventTemplate.update({
        where: { id },
        data: {
          ...rest,
          images: imgIds
            ? { set: imgIds.map((id: string) => ({ id })) }
            : undefined,
        },
        include: {
          owner: {
            select: {
              id: true,
              name: true,
              commissionPct: true,
              identityVerifiedAt: true,
            },
          },
          // NOTE: must match findTemplateById's include: the price breakdown
          // (EventTemplateSvc.withBreakdown) needs every item and the owner's
          // commissionPct, or the response after an update would be priced
          // without them.
          templateAssets: {
            include: {
              asset: { include: ITEM_PROVIDER, omit: NO_REJECTION_REASON },
            },
          },
          templateServices: {
            include: {
              service: { include: ITEM_PROVIDER, omit: NO_REJECTION_REASON },
            },
          },
          templateVenues: {
            include: { venue: { omit: NO_REJECTION_REASON } },
          },
          place: { select: PUBLIC_PLACE_SELECT },
          images: true,
          video: LISTING_VIDEO,
        },
      }),
    );
  }

  // SUBMIT FOR REVIEW
  static async submitTemplate(id: string, ownerId: string) {
    const template = await prisma.eventTemplate.findUnique({ where: { id } });
    if (!template) throw new Error("Template not found");
    if (template.ownerId !== ownerId) throw new Error("Unauthorized");
    if (template.status !== "draft")
      throw new Error(
        "Template is not in draft — already submitted or published",
      );
    return this.retiring(
      prisma.eventTemplate.update({
        where: { id },
        data: { status: "pending" },
        select: {
          id: true,
          name: true,
          status: true,
          ownerId: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
    );
  }

  // ASSETS
  static async attachAsset(
    templateId: string,
    assetId?: string,
    quantity: number = 1,
    matchData?: MatchData,
    description?: string,
    matchedAt?: Date,
    agreedPrice?: number,
    isOptional?: boolean,
  ) {
    return this.retiring(
      prisma.eventTemplateAsset.create({
        data: {
          templateId,
          assetId,
          quantity,
          description,
          matchedAt,
          agreedPrice: agreedPrice ?? 0,
          isOptional: isOptional ?? false,
          ...(matchData || {}),
        },
        include: { asset: { omit: NO_REJECTION_REASON } },
      }),
    );
  }

  static async updateAssetMatch(
    id: string,
    data: Prisma.EventTemplateAssetUncheckedUpdateInput,
  ) {
    return this.retiring(
      prisma.eventTemplateAsset.update({
        where: { id },
        data,
        include: { asset: { omit: NO_REJECTION_REASON } },
      }),
    );
  }

  static async searchAssetsByLocation(filters: {
    state?: string;
    country?: string;
    category?: string;
  }) {
    return prisma.asset.findMany({
      where: {
        ...(filters.state && { state: filters.state }),
        ...(filters.country && { country: filters.country }),
        ...(filters.category && {
          category: filters.category as AssetCategory,
        }),
        status: AssetStatus.available,
        deletedAt: null,
      },
      include: {
        owner: { select: { id: true, name: true } },
        images: true,
        video: LISTING_VIDEO,
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /** Sets one line's optional flag; the line and its answer stay (api#459). */
  static async setLineOptional(
    kind: "asset" | "service" | "venue",
    templateId: string,
    listingId: string,
    isOptional: boolean,
  ) {
    const data = { isOptional };
    if (kind === "asset") {
      return this.retiring(
        prisma.eventTemplateAsset.updateMany({
          where: { templateId, assetId: listingId },
          data,
        }),
      );
    }
    if (kind === "service") {
      return this.retiring(
        prisma.eventTemplateService.updateMany({
          where: { templateId, serviceId: listingId },
          data,
        }),
      );
    }
    return this.retiring(
      prisma.eventTemplateVenue.updateMany({
        where: { templateId, venueId: listingId },
        data,
      }),
    );
  }

  static async removeAsset(templateId: string, assetId: string) {
    return this.retiring(
      prisma.eventTemplateAsset.deleteMany({
        where: { templateId, assetId },
      }),
    );
  }

  // SERVICES
  static async attachService(
    templateId: string,
    serviceId?: string,
    matchData?: MatchData,
    description?: string,
    matchedAt?: Date,
    agreedPrice?: number,
    isOptional?: boolean,
  ) {
    return this.retiring(
      prisma.eventTemplateService.create({
        data: {
          templateId,
          serviceId,
          description,
          matchedAt,
          agreedPrice: agreedPrice ?? 0,
          isOptional: isOptional ?? false,
          ...(matchData || {}),
        },
        include: { service: { omit: NO_REJECTION_REASON } },
      }),
    );
  }

  static async updateServiceMatch(
    id: string,
    data: Prisma.EventTemplateServiceUncheckedUpdateInput,
  ) {
    return this.retiring(
      prisma.eventTemplateService.update({
        where: { id },
        data,
        include: { service: { omit: NO_REJECTION_REASON } },
      }),
    );
  }

  static async searchServicesByLocation(filters: {
    state?: string;
    country?: string;
    category?: string;
  }) {
    return prisma.service.findMany({
      where: {
        ...(filters.state && { state: filters.state }),
        ...(filters.country && { country: filters.country }),
        ...(filters.category && {
          category: filters.category as ServiceCategory,
        }),
        status: ServiceStatus.available,
        deletedAt: null,
      },
      include: {
        owner: { select: { id: true, name: true } },
        images: true,
        video: LISTING_VIDEO,
      },
      orderBy: { createdAt: "desc" },
    });
  }

  static async removeService(templateId: string, serviceId: string) {
    return this.retiring(
      prisma.eventTemplateService.deleteMany({
        where: { templateId, serviceId },
      }),
    );
  }

  // VENUES
  /**
   * `tx`: when supplied (the match-flow atomicity refactor), this participates
   * in the caller's own transaction and deliberately skips `retiring`'s cache
   * invalidation — invalidating mid-transaction would act on state that might
   * still roll back. The caller is responsible for invalidating
   * eventTemplateCache itself, once, after its transaction commits.
   */
  static async attachVenue(
    templateId: string,
    venueId?: string,
    matchData?: MatchData,
    description?: string,
    matchedAt?: Date,
    agreedPrice?: number,
    isOptional?: boolean,
    tx?: AppTransactionClient,
  ) {
    const create = (client: AppTransactionClient) =>
      client.eventTemplateVenue.create({
        data: {
          templateId,
          venueId,
          description,
          matchedAt,
          agreedPrice: agreedPrice ?? 0,
          isOptional: isOptional ?? false,
          ...(matchData || {}),
        },
        include: { venue: { omit: NO_REJECTION_REASON } },
      });

    if (tx) return create(tx);
    return this.retiring(create(prisma));
  }

  static async updateVenueMatch(
    id: string,
    data: Prisma.EventTemplateVenueUncheckedUpdateInput,
  ) {
    return this.retiring(
      prisma.eventTemplateVenue.update({
        where: { id },
        data,
        include: { venue: { omit: NO_REJECTION_REASON } },
      }),
    );
  }

  static async searchVenuesByLocation(filters: {
    state?: string;
    country?: string;
    category?: string;
  }) {
    return prisma.venue.findMany({
      where: {
        ...(filters.state && { state: filters.state }),
        ...(filters.country && { country: filters.country }),
        ...(filters.category && {
          category: filters.category as VenueCategory,
        }),
        status: VenueStatus.available,
      },
      include: { mayor: { select: { id: true, name: true } }, images: true },
      orderBy: { createdAt: "desc" },
    });
  }

  static async removeVenue(templateId: string, venueId: string) {
    return this.retiring(
      prisma.eventTemplateVenue.deleteMany({
        where: { templateId, venueId },
      }),
    );
  }

  /** A published package left with no venue goes back to a draft. */
  static async reopenIfNoVenue(id: string): Promise<boolean> {
    const { count } = await this.retiring(
      prisma.eventTemplate.updateMany({
        where: {
          id,
          status: EventTemplateStatus.published,
          templateVenues: { none: { venueId: { not: null } } },
        },
        data: { status: EventTemplateStatus.draft, isPublic: false },
      }),
    );
    return count > 0;
  }

  /** A package's venue lines, as `hasVenue` reads them. */
  static async findVenueLines(id: string) {
    return prisma.eventTemplateVenue.findMany({
      where: { templateId: id },
      select: { id: true, venueId: true, venue: { select: { status: true } } },
    });
  }

  /** A package's venue lines and Place, for the location rule (api#520). */
  static async findLocation(id: string) {
    const [lines, template] = await Promise.all([
      this.findVenueLines(id),
      prisma.eventTemplate.findUnique({
        where: { id },
        select: { place: { select: { archivedAt: true } } },
      }),
    ]);
    return { lines, place: template?.place ?? null };
  }

  /**
   * Puts a package at a Place, or clears it (api#520). `dropPin` as it leaves
   * a private Place: its stored pin goes in the same write, wherever it
   * pointed, and it gets none until its host chooses one (api#840).
   */
  static async setPlace(id: string, placeId: string | null, dropPin: boolean) {
    return this.retiring(
      prisma.eventTemplate.update({
        where: { id },
        data: {
          placeId,
          ...(dropPin ? { lat: null, lng: null, needsNewPin: true } : {}),
        },
        select: {
          id: true,
          placeId: true,
          needsNewPin: true,
          place: { select: PUBLIC_PLACE_SELECT },
        },
      }),
    );
  }

  /** Whether the host still has to choose this package's map pin (api#840). */
  static async needsNewPin(id: string) {
    const row = await prisma.eventTemplate.findUnique({
      where: { id },
      select: { needsNewPin: true },
    });
    return row?.needsNewPin ?? false;
  }

  // TRENDING — top N public templates in a category ranked by approved-Event count
  static async findTrendingByCategory(category: string, limit = 4) {
    // Count approved Events per templateId within this category
    const counts = await prisma.event.groupBy({
      by: ["templateId"],
      where: {
        templateId: { not: null },
        eventCategory: category as EventCategory,
        requestStatus: "approved",
      },
      _count: { templateId: true },
      orderBy: { _count: { templateId: "desc" } },
      take: limit,
    });

    if (counts.length === 0) return [];

    const templateIds = counts
      .map((c) => c.templateId)
      .filter((id): id is string => id !== null);

    const templates = await prisma.eventTemplate.findMany({
      where: { id: { in: templateIds }, isPublic: true },
      include: {
        owner: { select: { id: true, name: true } },
        images: { take: 1 },
      },
    });

    // Re-order to match descending booking count
    return templateIds
      .map((id) => {
        const t = templates.find((t) => t.id === id);
        const bookingCount =
          counts.find((c) => c.templateId === id)?._count.templateId ?? 0;
        return t ? { ...t, bookingCount } : null;
      })
      .filter((t): t is NonNullable<typeof t> => t !== null);
  }

  /**
   * A package line with the Supplier who answers it: the item's owner, or
   * the venue's Mayor. For checking that a preview is asked by its Supplier.
   */
  static async findLineSupplier(
    type: "asset" | "service" | "venue",
    lineId: string,
  ): Promise<LineSupplier | null> {
    if (type === "asset") {
      const r = await prisma.eventTemplateAsset.findUnique({
        where: { id: lineId },
        select: {
          ...LINE_SUPPLIER_SELECT,
          asset: { select: { ownerId: true } },
        },
      });
      return r && { ...pickLine(r), supplierId: r.asset?.ownerId ?? null };
    }
    if (type === "service") {
      const r = await prisma.eventTemplateService.findUnique({
        where: { id: lineId },
        select: {
          ...LINE_SUPPLIER_SELECT,
          service: { select: { ownerId: true } },
        },
      });
      return r && { ...pickLine(r), supplierId: r.service?.ownerId ?? null };
    }
    const r = await prisma.eventTemplateVenue.findUnique({
      where: { id: lineId },
      select: { ...LINE_SUPPLIER_SELECT, venue: { select: { mayorId: true } } },
    });
    return r && { ...pickLine(r), supplierId: r.venue?.mayorId ?? null };
  }

  /**
   * A package as an invited Supplier previews it (api#600): the plan and who
   * is in it, with no prices, markup or fees. The Supplier's own price is
   * added by the service from their line alone.
   */
  static async findForSupplierPreview(id: string) {
    const line = {
      id: true,
      description: true,
      isOptional: true,
      matched: true,
      matchRequestStatus: true,
    } as const;
    return prisma.eventTemplate.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        description: true,
        category: true,
        status: true,
        targetCity: true,
        targetState: true,
        targetCountry: true,
        maxAttendees: true,
        // Per day or per event (api#858), shown beside the price.
        billing: true,
        // Private documents keep `url` empty; only pictures are shown.
        images: { where: { url: { not: "" } }, select: { url: true }, take: 6 },
        owner: { select: { id: true, name: true, imgId: true } },
        place: { select: { id: true, name: true, city: true, state: true } },
        cancellationPolicy: { select: { name: true, description: true } },
        templateVenues: {
          select: {
            ...line,
            venue: {
              select: {
                id: true,
                name: true,
                city: true,
                state: true,
                capacity: true,
              },
            },
          },
        },
        templateAssets: {
          select: {
            ...line,
            quantity: true,
            asset: { select: { id: true, name: true, category: true } },
          },
        },
        templateServices: {
          select: {
            ...line,
            service: { select: { id: true, name: true, category: true } },
          },
        },
      },
    });
  }

  // DELETE TEMPLATE
  static async deleteTemplate(id: string) {
    return this.retiring(
      prisma.eventTemplate.delete({
        where: { id },
      }),
    );
  }
}
