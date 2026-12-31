import { prisma } from "../../utils/prisma";
import { reelLocationOf, ReelLocation } from "../../utils/reel-location";
import {
  PostType,
  FeedTab,
  Prisma,
  PostVisibility,
  ReactionType,
  AssetCategory,
  AssetStatus,
  EventTemplateStatus,
  ServiceCategory,
  ServiceStatus,
  VenueStatus,
  RoleType,
} from "@prisma/client";

const CITY_SELECT = {
  select: { city: true, state: true, country: true },
} as const;

/** Everything `reelLocationOf` reads, and nothing more precise. */
const LOCATION_SELECT = {
  locationCity: true,
  locationProvince: true,
  locationCountry: true,
  venue: CITY_SELECT,
  event: {
    select: {
      targetCity: true,
      targetState: true,
      targetCountry: true,
      place: CITY_SELECT,
      venueTransactions: {
        where: { status: { notIn: ["rejected", "cancelled"] } },
        orderBy: { id: "asc" },
        take: 1,
        select: { venue: CITY_SELECT },
      },
    },
  },
} satisfies Prisma.PostSelect;

const COMMENT_AUTHOR_SELECT = {
  select: {
    id: true,
    name: true,
    username: true,
    imgId: true,
    roleType: true,
    // Sent as `isDeleted` (userCard), never as the date.
    deletedAt: true,
  },
} as const;

const REPOST_SELECT = {
  select: {
    id: true,
    content: true,
    mediaUrls: true,
    type: true,
    createdAt: true,
    author: {
      select: {
        id: true,
        name: true,
        username: true,
        imgId: true,
        deletedAt: true,
      },
    },
  },
} as const;

const MEDIA_TAG_INCLUDE = {
  include: {
    user: {
      select: {
        id: true,
        name: true,
        username: true,
        imgId: true,
        deletedAt: true,
      },
    },
  },
  orderBy: { createdAt: "asc" as const },
} as const;

const AUTHOR_SELECT = {
  select: {
    id: true,
    name: true,
    username: true,
    imgId: true,
    roleType: true,
    systemRole: true,
    // Read only to hide a deleted author's passport; never sent.
    deletedAt: true,
    passport: {
      select: {
        id: true,
        paths: { select: { path: true } },
        userBadges: {
          select: {
            badge: {
              select: {
                id: true,
                name: true,
                icon: true,
                color: true,
                rarity: true,
              },
            },
          },
        },
        stamps: {
          select: {
            id: true,
            eventName: true,
            imageUrl: true,
            venueId: true,
            locationType: true,
            locationName: true,
            locationCity: true,
          },
          take: 5,
        },
      },
    },
  },
} as const;

const ENTITY_INCLUDE = {
  venue: {
    select: {
      id: true,
      name: true,
      category: true,
      price: true,
      billingRate: true,
      capacity: true,
      city: true,
      state: true,
      stampIconUrl: true,
      images: {
        select: { id: true, url: true },
        take: 3,
      },
    },
  },
  asset: {
    select: {
      id: true,
      name: true,
      category: true,
      price: true,
      billingRate: true,
      condition: true,
      city: true,
      images: {
        select: { id: true, url: true },
        take: 3,
      },
    },
  },
  service: {
    select: {
      id: true,
      name: true,
      category: true,
      price: true,
      billingRate: true,
      city: true,
      tags: true,
      images: {
        select: { id: true, url: true },
        take: 3,
      },
    },
  },
  event: {
    select: {
      id: true,
      name: true,
      description: true,
      eventCategory: true,
      startAt: true,
      endAt: true,
      guestCount: true,
      totalAmount: true,
      targetCity: true,
      // Read only to send `templateId` (api#824), never sent as is.
      template: { select: { id: true, isPublic: true, status: true } },
    },
  },
  review: {
    select: {
      id: true,
      rating: true,
      comment: true,
      entityId: true,
      entityType: true,
      createdAt: true,
    },
  },
  stamp: {
    select: {
      id: true,
      eventName: true,
      eventDate: true,
      location: true,
      imageUrl: true,
      venueId: true,
      venue: {
        select: {
          id: true,
          name: true,
          city: true,
        },
      },
    },
  },
  // Voter ids are included rather than gated behind a viewerId-conditional
  // (unlike PostLike above) so this one const can be spread as-is into every
  // existing query site — the frontend derives "did I vote" from the ids
  // itself. A community feed's vote lists are small enough that this is a
  // non-issue, unlike a public platform's polls.
  poll: {
    select: {
      id: true,
      options: {
        orderBy: { position: "asc" as const },
        select: {
          id: true,
          label: true,
          position: true,
          votesCount: true,
          votes: { select: { userId: true } },
        },
      },
    },
  },
} as const;

/**
 * A deleted account's public posts stay, under "Deleted User" (D3), but the
 * author card stops carrying their passport: no stamps or badges of someone
 * who left. `deletedAt` itself is dropped from the response.
 */
function hideDeletedAuthor<
  T extends { author: { deletedAt: Date | null; passport: unknown } },
>(raw: T) {
  const post = withPackageId(raw);
  const { deletedAt, ...author } = post.author;
  const linked = post as unknown as {
    originalPost?: { author: { deletedAt: Date | null } } | null;
    mediaTags?: { user: { deletedAt: Date | null } }[];
  };
  return {
    ...post,
    author: {
      ...author,
      passport: deletedAt ? null : author.passport,
      isDeleted: deletedAt !== null,
    },
    ...(linked.originalPost
      ? {
          originalPost: {
            ...linked.originalPost,
            author: userCard(linked.originalPost.author),
          },
        }
      : {}),
    ...(linked.mediaTags
      ? {
          mediaTags: linked.mediaTags.map((tag) => ({
            ...tag,
            user: userCard(tag.user),
          })),
        }
      : {}),
  };
}

/**
 * A post's event carries the package it was made from as `templateId`
 * (api#824), so a reel's I'm in can open the package and its dates. Only a
 * public, published package is named: a private one stays null.
 */
function withPackageId<T>(post: T): T {
  const linked = post as unknown as {
    event?: {
      template?: { id: string; isPublic: boolean; status: string } | null;
    } | null;
  };
  if (!linked.event || !("template" in linked.event)) return post;
  const { template, ...event } = linked.event;
  const open = template?.isPublic === true && template.status === "published";
  return {
    ...post,
    event: { ...event, templateId: open ? template.id : null },
  } as T;
}

/**
 * A person shown on a post, comment or tag, with `isDeleted` in place of
 * the date their account was deleted (api#794): clients stop linking to a
 * profile that no longer exists, and the date itself is never sent.
 */
function userCard<U extends { deletedAt: Date | null }>(user: U) {
  const { deletedAt, ...rest } = user;
  return { ...rest, isDeleted: deletedAt !== null };
}

/** A comment with its author as a `userCard`. */
function withAuthorCard<T extends { author: { deletedAt: Date | null } }>(
  comment: T,
) {
  return { ...comment, author: userCard(comment.author) };
}

export interface FeedFilters {
  tab?: FeedTab;
  type?: PostType;
  authorId?: string;
  search?: string;
  viewerId?: string;
  /**
   * Provider categories (api#871): only posts by someone with a live listing
   * in one of them, or about such a listing. `venues` is any venue; `events`
   * is any public, published event package (api#890).
   */
  categories?: string[];
}

/**
 * The categories the feed can be narrowed to: `venues`, `events` (event
 * packages, api#890), then every service and gear category.
 */
export const FEED_CATEGORIES: readonly string[] = [
  "venues",
  "events",
  ...Object.values(ServiceCategory),
  ...Object.values(AssetCategory),
];

/**
 * The public listings in `categories`, one filter per kind; a kind with no
 * category asked for is absent.
 */
export function listingFilters(categories: readonly string[]): {
  venue?: Prisma.VenueWhereInput;
  service?: Prisma.ServiceWhereInput;
  asset?: Prisma.AssetWhereInput;
  template?: Prisma.EventTemplateWhereInput;
} {
  const services = Object.values(ServiceCategory).filter((c) =>
    categories.includes(c),
  );
  const assets = Object.values(AssetCategory).filter((c) =>
    categories.includes(c),
  );
  return {
    ...(categories.includes("venues") && {
      venue: { status: VenueStatus.available },
    }),
    // The packages anyone can book, as on the map (api#890).
    ...(categories.includes("events") && {
      template: { isPublic: true, status: EventTemplateStatus.published },
    }),
    ...(services.length > 0 && {
      service: {
        category: { in: services },
        status: ServiceStatus.available,
        deletedAt: null,
      },
    }),
    ...(assets.length > 0 && {
      asset: {
        category: { in: assets },
        status: { in: [AssetStatus.available, AssetStatus.reserved] },
        deletedAt: null,
      },
    }),
  };
}

/**
 * Posts in one of [categories]: a post about a listing counts for that
 * listing's category only; a post about no listing counts for every category
 * its author has a live listing in. Matches nothing when none of them is a
 * category the feed knows.
 */
export function categoryWhere(
  categories: readonly string[],
): Prisma.PostWhereInput {
  const { venue, service, asset, template } = listingFilters(categories);
  const about: Prisma.PostWhereInput[] = [];
  const owns: Prisma.UserWhereInput[] = [];
  if (venue) {
    about.push({ venue });
    owns.push({ venues: { some: venue } });
  }
  if (service) {
    about.push({ service });
    owns.push({ services: { some: service } });
  }
  if (asset) {
    about.push({ asset });
    owns.push({ assets: { some: asset } });
  }
  // A post about an event made from such a package, or its owner's own.
  if (template) {
    about.push({ event: { template } });
    owns.push({ eventTemplates: { some: template } });
  }
  const or: Prisma.PostWhereInput[] =
    about.length === 0
      ? []
      : [
          ...about,
          {
            venueId: null,
            serviceId: null,
            assetId: null,
            author: { OR: owns },
          },
        ];
  // Nothing it knows: nothing matches, rather than everything.
  return or.length > 0 ? { OR: or } : { id: { in: [] } };
}

/** A box on the map, in degrees. */
export interface MapBox {
  north: number;
  south: number;
  east: number;
  west: number;
}

/** What a map pin needs from a venue, service or gear listing. */
const MAP_LISTING_SELECT = {
  id: true,
  name: true,
  city: true,
  lat: true,
  lng: true,
  price: true,
  billingRate: true,
  images: {
    where: { deletedAt: null, isPrivate: false },
    take: 1,
    orderBy: { createdAt: "asc" },
    select: { url: true },
  },
} as const;

/** A Foxer with a listing in a category and no reel yet, as Home shows them. */
export interface ProviderCard {
  foxer: {
    id: string;
    name: string;
    image: string | null;
    city: string | null;
  };
  listing: {
    kind: "venue" | "service" | "asset";
    id: string;
    name: string;
    category: string;
    city: string | null;
    price: string;
    billingRate: string;
    imageUrl: string | null;
  };
}

const CARD_LISTING_SELECT = {
  id: true,
  name: true,
  city: true,
  price: true,
  billingRate: true,
  images: {
    where: { deletedAt: null, isPrivate: false },
    take: 1,
    orderBy: { createdAt: "asc" },
    select: { url: true },
  },
} as const;

export interface QueryFeedOptions extends FeedFilters {
  limit?: number;
  cursor?: string;
  /**
   * Newest first. `pinnedFirst` keeps the original order (pinned posts on
   * top), which is what a request without a `mode` gets, so older mobile
   * builds keep working; an explicit `mode=recent` is strictly newest-first.
   */
  pinnedFirst?: boolean;
}

/** The few columns the For you ranking reads, for hundreds of posts at once. */
const RANKABLE_SELECT = {
  id: true,
  authorId: true,
  createdAt: true,
  likesCount: true,
  commentsCount: true,
  sharesCount: true,
} as const;

export type RankableRow = Prisma.PostGetPayload<{
  select: typeof RANKABLE_SELECT;
}>;

export default class FeedRepo {
  /**
   * Who may see what, shared by every feed query (Recent, both For you pools,
   * the featured pick and the new-posts count) so none of them can drift: a
   * "followers"-visibility post from someone the viewer doesn't follow must
   * never reach any of them.
   */
  private static buildFeedWhere(
    filters: FeedFilters,
    followingIds: Set<string>,
  ): Prisma.PostWhereInput {
    const { tab, type, authorId, search, viewerId, categories } = filters;

    const andClauses: Prisma.PostWhereInput[] = [{ isArchived: false }];
    if (tab) andClauses.push({ tab });
    if (categories && categories.length > 0) {
      andClauses.push(categoryWhere(categories));
    }
    if (type) andClauses.push({ type });
    if (authorId) andClauses.push({ authorId });

    if (search && search.trim().length > 0) {
      const term = search.trim();
      andClauses.push({
        OR: [
          { content: { contains: term, mode: "insensitive" } },
          { author: { name: { contains: term, mode: "insensitive" } } },
          { author: { username: { contains: term, mode: "insensitive" } } },
        ],
      });
    }

    const visibilityOr: Prisma.PostWhereInput[] = [
      { visibility: PostVisibility.public },
    ];
    if (viewerId) {
      visibilityOr.push({ authorId: viewerId });
      if (followingIds.size > 0) {
        visibilityOr.push({
          visibility: PostVisibility.followers,
          authorId: { in: [...followingIds] },
        });
      }
    }
    andClauses.push({ OR: visibilityOr });

    if (viewerId) {
      andClauses.push({ hiddenFor: { none: { userId: viewerId } } });
    }

    return { AND: andClauses };
  }

  private static postInclude(viewerId?: string) {
    return {
      author: AUTHOR_SELECT,
      ...ENTITY_INCLUDE,
      originalPost: REPOST_SELECT,
      mediaTags: MEDIA_TAG_INCLUDE,
      ...(viewerId
        ? {
            likes: {
              where: { userId: viewerId },
              select: { userId: true, type: true },
            },
            shares: {
              where: { userId: viewerId },
              select: { userId: true },
            },
          }
        : {}),
    } satisfies Prisma.PostInclude;
  }

  /** The viewer's own reaction, follow state and reaction counts, per post. */
  private static async formatPosts<
    T extends {
      id: string;
      authorId: string;
      author: { deletedAt: Date | null; passport: unknown };
      likes?: { type: ReactionType }[];
      shares?: { userId: string }[];
    },
  >(posts: T[], viewerId: string | undefined, followingIds: Set<string>) {
    const ids = posts.map((p) => p.id);
    const [reactionCounts, locations] = await Promise.all([
      FeedRepo.findReactionCounts(ids),
      FeedRepo.findLocations(ids),
    ]);
    return posts.map((p) => {
      const myReaction = viewerId ? p.likes?.[0] : undefined;
      const { likes: _likes, shares, ...rest } = p;
      return {
        ...hideDeletedAuthor(rest),
        isLikedByMe: !!myReaction,
        isSharedByMe: (shares?.length ?? 0) > 0,
        myReaction: myReaction?.type ?? null,
        isFollowingAuthor: viewerId ? followingIds.has(p.authorId) : false,
        reactionCounts: reactionCounts.get(p.id) ?? [],
        location: locations.get(p.id) ?? null,
      };
    });
  }

  /** Where each post is; posts with no location are absent. */
  static async findLocations(ids: string[]) {
    const found = new Map<string, ReelLocation>();
    if (ids.length === 0) return found;
    const rows = await prisma.post.findMany({
      where: { id: { in: ids } },
      select: { id: true, ...LOCATION_SELECT },
    });
    for (const row of rows) {
      const location = reelLocationOf(row);
      if (location) found.set(row.id, location);
    }
    return found;
  }

  /**
   * Public listings pinned inside `box` for the Home map (api#871): venues
   * when asked, and Provider Foxers' services and gear in `categories` (all
   * of them when `categories` is null), newest first, at most `limit` each.
   */
  static async findMapListings(
    box: MapBox,
    categories: readonly string[] | null,
    limit: number,
  ) {
    const inBox = {
      lat: { gte: box.south, lte: box.north },
      lng: { gte: box.west, lte: box.east },
    };
    const provider: Prisma.UserWhereInput = {
      roleType: { has: RoleType.providerFoxer },
      deletedAt: null,
    };
    const all = categories === null;
    const { venue, service, asset } = all
      ? {
          venue: { status: VenueStatus.available },
          service: { status: ServiceStatus.available, deletedAt: null },
          asset: {
            status: { in: [AssetStatus.available, AssetStatus.reserved] },
            deletedAt: null,
          },
        }
      : listingFilters(categories);
    const owner = { select: { id: true, name: true } } as const;
    const newest = { createdAt: "desc" } as const;
    const [venues, services, assets] = await Promise.all([
      venue
        ? prisma.venue.findMany({
            where: { ...venue, ...inBox },
            select: { ...MAP_LISTING_SELECT, mayor: owner },
            orderBy: newest,
            take: limit,
          })
        : [],
      service
        ? prisma.service.findMany({
            where: { ...service, ...inBox, owner: provider },
            select: { ...MAP_LISTING_SELECT, category: true, owner },
            orderBy: newest,
            take: limit,
          })
        : [],
      asset
        ? prisma.asset.findMany({
            where: { ...asset, ...inBox, owner: provider },
            select: { ...MAP_LISTING_SELECT, category: true, owner },
            orderBy: newest,
            take: limit,
          })
        : [],
    ]);
    return { venues, services, assets };
  }

  /**
   * The newest public video reel for each listing and event template given:
   * one about it, else (listings only) one of its owner's about nothing in
   * particular. Keys are `venue:<id>`, `service:<id>`, `asset:<id>` and
   * `event:<templateId>`.
   */
  static async findMapReels(ids: {
    venues: string[];
    services: string[];
    assets: string[];
    templates: string[];
    owners: {
      kind: "venue" | "service" | "asset";
      id: string;
      ownerId: string;
    }[];
  }) {
    const owners = [...new Set(ids.owners.map((o) => o.ownerId))];
    const rows = await prisma.$queryRaw<
      {
        id: string;
        venueId: string | null;
        serviceId: string | null;
        assetId: string | null;
        authorId: string;
        templateId: string | null;
        loose: boolean;
      }[]
    >`
      SELECT p."id", p."venueId", p."serviceId", p."assetId", p."authorId",
        e."templateId",
        (p."venueId" IS NULL AND p."serviceId" IS NULL AND p."assetId" IS NULL
          AND p."eventId" IS NULL) AS "loose"
      FROM "feed_posts" p
      LEFT JOIN "events" e ON e."id" = p."eventId"
      WHERE p."isArchived" = false
        AND p."visibility" = 'public'
        AND (
          p."venueId" = ANY(${ids.venues})
          OR p."serviceId" = ANY(${ids.services})
          OR p."assetId" = ANY(${ids.assets})
          OR e."templateId" = ANY(${ids.templates})
          OR p."authorId" = ANY(${owners})
        )
        AND EXISTS (
          SELECT 1 FROM unnest(p."mediaUrls") AS url
          WHERE split_part(url, '?', 1) ~* '\\.(mp4|mov|webm|m4v)$'
        )
      ORDER BY p."createdAt" DESC, p."id" DESC`;
    const reels = new Map<string, string>();
    const loose = new Map<string, string>();
    const keep = (key: string, id: string) => {
      if (!reels.has(key)) reels.set(key, id);
    };
    for (const r of rows) {
      if (r.venueId) keep(`venue:${r.venueId}`, r.id);
      if (r.serviceId) keep(`service:${r.serviceId}`, r.id);
      if (r.assetId) keep(`asset:${r.assetId}`, r.id);
      if (r.templateId) keep(`event:${r.templateId}`, r.id);
      if (r.loose && !loose.has(r.authorId)) loose.set(r.authorId, r.id);
    }
    for (const o of ids.owners) {
      const own = loose.get(o.ownerId);
      if (own) keep(`${o.kind}:${o.id}`, own);
    }
    return reels;
  }

  /**
   * Foxers with a public listing in one of `categories` who have no public
   * video reel yet, newest account first, each with one such listing (a
   * service or gear first, then a venue). Services and gear count only for
   * Provider Foxers, as in the public browse.
   */
  static async findProvidersWithoutReels(options: {
    categories: readonly string[];
    limit: number;
    cursor?: string;
  }): Promise<{ items: ProviderCard[]; nextCursor: string | null }> {
    const { limit, cursor } = options;
    const { venue, service, asset } = listingFilters(options.categories);
    const provider: Prisma.UserWhereInput = {
      roleType: { has: RoleType.providerFoxer },
    };
    const owns: Prisma.UserWhereInput[] = [
      ...(venue ? [{ venues: { some: venue } }] : []),
      ...(service ? [{ ...provider, services: { some: service } }] : []),
      ...(asset ? [{ ...provider, assets: { some: asset } }] : []),
    ];
    if (owns.length === 0) return { items: [], nextCursor: null };

    const withReels = await prisma.$queryRaw<{ authorId: string }[]>`
      SELECT DISTINCT "authorId" FROM "feed_posts"
      WHERE "isArchived" = false
        AND "visibility" = 'public'
        AND EXISTS (
          SELECT 1 FROM unnest("mediaUrls") AS url
          WHERE split_part(url, '?', 1) ~* '\\.(mp4|mov|webm|m4v)$'
        )`;
    const none = { id: { in: [] as string[] } };
    const newest = { createdAt: "desc" } as const;
    const users = await prisma.user.findMany({
      where: {
        deletedAt: null,
        id: { notIn: withReels.map((r) => r.authorId) },
        OR: owns,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      skip: cursor ? 1 : 0,
      cursor: cursor ? { id: cursor } : undefined,
      select: {
        id: true,
        name: true,
        image: true,
        city: true,
        roleType: true,
        venues: {
          where: venue ?? none,
          take: 1,
          orderBy: newest,
          select: CARD_LISTING_SELECT,
        },
        services: {
          where: service ?? none,
          take: 1,
          orderBy: newest,
          select: { ...CARD_LISTING_SELECT, category: true },
        },
        assets: {
          where: asset ?? none,
          take: 1,
          orderBy: newest,
          select: { ...CARD_LISTING_SELECT, category: true },
        },
      },
    });

    const hasNextPage = users.length > limit;
    const page = hasNextPage ? users.slice(0, limit) : users;
    const items: ProviderCard[] = [];
    for (const u of page) {
      const isProvider = u.roleType.includes(RoleType.providerFoxer);
      const listed =
        (isProvider &&
          u.services[0] && {
            kind: "service" as const,
            ...u.services[0],
          }) ||
        (isProvider &&
          u.assets[0] && {
            kind: "asset" as const,
            ...u.assets[0],
          }) ||
        (u.venues[0] && {
          kind: "venue" as const,
          ...u.venues[0],
          category: "venues",
        });
      if (!listed) continue;
      items.push({
        foxer: { id: u.id, name: u.name, image: u.image, city: u.city },
        listing: {
          kind: listed.kind,
          id: listed.id,
          name: listed.name,
          category: listed.category,
          city: listed.city ?? null,
          price: listed.price.toString(),
          billingRate: listed.billingRate,
          imageUrl: listed.images[0]?.url ?? null,
        },
      });
    }
    return {
      items,
      nextCursor: hasNextPage ? page[page.length - 1].id : null,
    };
  }

  /**
   * Every video post the viewer may see up to `anchor`, newest first, with
   * where it is and whether they had seen it by then.
   */
  static async findReelCandidates(
    filters: FeedFilters,
    followingIds: Set<string>,
    anchor: Date,
  ) {
    const videos = await prisma.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "feed_posts"
      WHERE EXISTS (
        SELECT 1 FROM unnest("mediaUrls") AS url
        WHERE split_part(url, '?', 1) ~* '\\.(mp4|mov|webm|m4v)$'
      )`;
    const { viewerId } = filters;
    const rows = await prisma.post.findMany({
      where: {
        AND: [
          FeedRepo.buildFeedWhere(filters, followingIds),
          { id: { in: videos.map((v) => v.id) } },
          { createdAt: { lte: anchor } },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        ...LOCATION_SELECT,
        ...(viewerId
          ? {
              views: {
                where: { userId: viewerId, createdAt: { lte: anchor } },
                select: { userId: true },
              },
            }
          : {}),
      },
    });
    return rows.map((row) => ({
      id: row.id,
      location: reelLocationOf(row),
      seen: ("views" in row ? (row.views as unknown[]).length : 0) > 0,
    }));
  }

  /** Recent: newest first, paged by post id. */
  static async findPosts(options: QueryFeedOptions) {
    const { limit = 20, cursor, viewerId, pinnedFirst = false } = options;

    // Fetched upfront (not just for this batch's authors) because it also
    // gates *which* posts are visible at all.
    const followingIds: Set<string> = viewerId
      ? await FeedRepo.getFollowingIds(viewerId)
      : new Set();

    const posts = await prisma.post.findMany({
      where: FeedRepo.buildFeedWhere(options, followingIds),
      take: limit + 1,
      skip: cursor ? 1 : 0,
      cursor: cursor ? { id: cursor } : undefined,
      orderBy: pinnedFirst
        ? [{ isPinned: "desc" }, { createdAt: "desc" }]
        : [{ createdAt: "desc" }, { id: "desc" }],
      include: FeedRepo.postInclude(viewerId),
    });

    const hasNextPage = posts.length > limit;
    const items = hasNextPage ? posts.slice(0, limit) : posts;
    return {
      posts: await FeedRepo.formatPosts(items, viewerId, followingIds),
      nextCursor: hasNextPage ? items[items.length - 1].id : null,
    };
  }

  /**
   * Everything the For you ranking needs for one session, as light rows:
   * - `fresh`: the newest `freshSize` posts at or before the anchor.
   * - `older`: every post older than those, each with its latest resurfacing
   *   at or before the anchor. Rows written after the anchor are ignored, so a
   *   session's own writes never change the list it is paging through.
   * - `pinned`: the pinned posts at or before the anchor, for the featured spot.
   */
  static async findRankingCandidates(
    filters: FeedFilters,
    followingIds: Set<string>,
    anchor: Date,
    freshSize: number,
  ) {
    const where = FeedRepo.buildFeedWhere(filters, followingIds);
    const atOrBeforeAnchor: Prisma.PostWhereInput = {
      AND: [where, { createdAt: { lte: anchor } }],
    };

    const [fresh, pinned] = await Promise.all([
      prisma.post.findMany({
        where: atOrBeforeAnchor,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: freshSize,
        select: RANKABLE_SELECT,
      }),
      prisma.post.findMany({
        where: { AND: [atOrBeforeAnchor, { isPinned: true }] },
        select: RANKABLE_SELECT,
      }),
    ]);

    const oldestFresh = fresh[fresh.length - 1];
    if (fresh.length < freshSize || !oldestFresh) {
      return { fresh, older: [], pinned };
    }

    const olderRows = await prisma.post.findMany({
      where: {
        AND: [
          atOrBeforeAnchor,
          {
            OR: [
              { createdAt: { lt: oldestFresh.createdAt } },
              { createdAt: oldestFresh.createdAt, id: { lt: oldestFresh.id } },
            ],
          },
        ],
      },
      select: {
        ...RANKABLE_SELECT,
        resurfacings: {
          where: { shownAt: { lte: anchor } },
          orderBy: { shownAt: "desc" },
          take: 1,
          select: { shownAt: true },
        },
      },
    });

    const older = olderRows.map(({ resurfacings, ...p }) => ({
      ...p,
      lastShownAt: resurfacings[0]?.shownAt ?? null,
    }));
    return { fresh, older, pinned };
  }

  /** Full posts for one page, in the order given. Ids no longer visible are dropped. */
  static async findPostsByIds(
    ids: string[],
    filters: FeedFilters,
    followingIds: Set<string>,
  ) {
    if (ids.length === 0) return [];
    const { viewerId } = filters;
    const rows = await prisma.post.findMany({
      where: {
        AND: [
          FeedRepo.buildFeedWhere(filters, followingIds),
          { id: { in: ids } },
        ],
      },
      include: FeedRepo.postInclude(viewerId),
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const ordered = ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
    return FeedRepo.formatPosts(ordered, viewerId, followingIds);
  }

  /** Posts newer than `since` the viewer may see, excluding their own. */
  static async countPostsSince(
    filters: FeedFilters,
    followingIds: Set<string>,
    since: Date,
  ): Promise<number> {
    const and: Prisma.PostWhereInput[] = [
      FeedRepo.buildFeedWhere(filters, followingIds),
      { createdAt: { gt: since } },
    ];
    if (filters.viewerId) and.push({ authorId: { not: filters.viewerId } });
    return prisma.post.count({ where: { AND: and } });
  }

  static async recordResurfacings(postIds: string[]): Promise<void> {
    if (postIds.length === 0) return;
    await prisma.postResurfacing.createMany({
      data: postIds.map((postId) => ({ postId })),
    });
  }

  /**
   * Deletes resurfacing rows older than `before`, keeping each post's latest:
   * only the latest one counts toward a boost, and once it is older than the
   * cap's ~10.3 days no older row can change anything.
   */
  static async pruneResurfacings(before: Date): Promise<number> {
    return prisma.$executeRaw`
      DELETE FROM "post_resurfacings" r
      WHERE r."shownAt" < ${before}
        AND EXISTS (
          SELECT 1 FROM "post_resurfacings" newer
          WHERE newer."postId" = r."postId" AND newer."shownAt" > r."shownAt"
        )`;
  }

  /**
   * How many of each reaction every post in [postIds] has, most chosen first,
   * so a client can show the post's reaction emojis beside its total. One
   * grouped query for the whole page; posts with no reactions are absent.
   */
  static async findReactionCounts(
    postIds: string[],
  ): Promise<Map<string, { type: string; count: number }[]>> {
    const counts = new Map<string, { type: string; count: number }[]>();
    if (postIds.length === 0) return counts;
    const rows = await prisma.postLike.groupBy({
      by: ["postId", "type"],
      where: { postId: { in: postIds } },
      _count: { type: true },
    });
    for (const r of rows) {
      const list = counts.get(r.postId) ?? [];
      list.push({ type: r.type, count: r._count.type });
      counts.set(r.postId, list);
    }
    for (const list of counts.values()) list.sort((a, b) => b.count - a.count);
    return counts;
  }

  static async getFollowingIds(userId: string): Promise<Set<string>> {
    const rows = await prisma.follow.findMany({
      where: { followerId: userId, status: "accepted" },
      select: { followingId: true },
    });
    return new Set(rows.map((f) => f.followingId));
  }

  // Whether `viewerId` is allowed to see `post` at all — same gate as the
  // list query's visibility OR, applied to a single already-fetched post
  // (getPostById fetches by id directly, so it can't filter in the WHERE
  // the way the list query does).
  static async canView(
    post: { authorId: string; visibility: PostVisibility },
    viewerId?: string,
  ): Promise<boolean> {
    if (post.visibility === PostVisibility.public) return true;
    if (!viewerId) return false;
    if (post.authorId === viewerId) return true;
    if (post.visibility === PostVisibility.only_me) return false;
    const isFollowing = await prisma.follow.findUnique({
      where: {
        followerId_followingId: {
          followerId: viewerId,
          followingId: post.authorId,
        },
      },
    });
    return isFollowing?.status === "accepted";
  }

  static async findPostById(id: string, viewerId?: string) {
    const post = await prisma.post.findUnique({
      where: { id },
      include: {
        author: AUTHOR_SELECT,
        ...ENTITY_INCLUDE,
        originalPost: REPOST_SELECT,
        mediaTags: MEDIA_TAG_INCLUDE,
        ...(viewerId
          ? {
              likes: {
                where: { userId: viewerId },
                select: { userId: true, type: true },
              },
              shares: {
                where: { userId: viewerId },
                select: { userId: true },
              },
            }
          : {}),
      },
    });

    if (!post) return null;
    if (!(await FeedRepo.canView(post, viewerId))) return null;

    const myReaction = viewerId ? post.likes?.[0] : undefined;
    const isFollowingAuthor = viewerId
      ? await prisma.follow
          .findUnique({
            where: {
              followerId_followingId: {
                followerId: viewerId,
                followingId: post.authorId,
              },
            },
          })
          .then((f) => !!f)
      : false;
    const { likes: _likes, shares, ...rest } = post;
    const [reactionCounts, locations] = await Promise.all([
      FeedRepo.findReactionCounts([post.id]),
      FeedRepo.findLocations([post.id]),
    ]);
    return {
      ...hideDeletedAuthor(rest),
      location: locations.get(post.id) ?? null,
      isLikedByMe: !!myReaction,
      isSharedByMe: (shares?.length ?? 0) > 0,
      myReaction: myReaction?.type ?? null,
      reactionCounts: reactionCounts.get(post.id) ?? [],
      isFollowingAuthor,
    };
  }

  static async createPost(data: {
    authorId: string;
    type: PostType;
    tab: FeedTab;
    content: string;
    mediaUrls?: string[];
    visibility?: PostVisibility;
    venueId?: string | null;
    assetId?: string | null;
    serviceId?: string | null;
    eventId?: string | null;
    reviewId?: string | null;
    stampId?: string | null;
    originalPostId?: string | null;
    locationCity?: string | null;
    locationProvince?: string | null;
    locationCountry?: string | null;
    mediaTags?: { mediaUrl: string; userId: string; x: number; y: number }[];
    pollOptions?: string[];
  }) {
    return prisma.$transaction(async (tx) => {
      const post = await tx.post.create({
        data: {
          authorId: data.authorId,
          type: data.type,
          tab: data.tab,
          content: data.content,
          mediaUrls: data.mediaUrls || [],
          visibility: data.visibility || PostVisibility.public,
          venueId: data.venueId || null,
          assetId: data.assetId || null,
          serviceId: data.serviceId || null,
          eventId: data.eventId || null,
          reviewId: data.reviewId || null,
          stampId: data.stampId || null,
          originalPostId: data.originalPostId || null,
          locationCity: data.locationCity || null,
          locationProvince: data.locationProvince || null,
          locationCountry: data.locationCountry || null,
        },
      });

      if (data.mediaTags && data.mediaTags.length > 0) {
        await tx.postMediaTag.createMany({
          data: data.mediaTags.map((t) => ({
            postId: post.id,
            mediaUrl: t.mediaUrl,
            userId: t.userId,
            x: t.x,
            y: t.y,
          })),
        });
      }

      if (data.pollOptions && data.pollOptions.length > 0) {
        await tx.poll.create({
          data: {
            postId: post.id,
            options: {
              create: data.pollOptions.map((label, position) => ({
                label,
                position,
              })),
            },
          },
        });
      }

      return tx.post
        .findUniqueOrThrow({
          where: { id: post.id },
          include: {
            author: AUTHOR_SELECT,
            ...ENTITY_INCLUDE,
            originalPost: REPOST_SELECT,
            mediaTags: MEDIA_TAG_INCLUDE,
          },
        })
        .then(hideDeletedAuthor);
    });
  }

  // Single-choice: casting a new vote first removes whichever option (if
  // any) this user had already voted for on the same poll, so a user is
  // never counted against two options at once.
  static async voteOnPoll(pollId: string, optionId: string, userId: string) {
    return prisma.$transaction(async (tx) => {
      const previous = await tx.pollVote.findFirst({
        where: { userId, option: { pollId } },
        select: { pollOptionId: true },
      });

      if (previous?.pollOptionId === optionId) {
        // Voting for the option you already picked is a toggle-off.
        await tx.pollVote.delete({
          where: {
            pollOptionId_userId: { pollOptionId: optionId, userId },
          },
        });
        await tx.pollOption.update({
          where: { id: optionId },
          data: { votesCount: { decrement: 1 } },
        });
      } else {
        if (previous) {
          await tx.pollVote.delete({
            where: {
              pollOptionId_userId: {
                pollOptionId: previous.pollOptionId,
                userId,
              },
            },
          });
          await tx.pollOption.update({
            where: { id: previous.pollOptionId },
            data: { votesCount: { decrement: 1 } },
          });
        }
        await tx.pollVote.create({ data: { pollOptionId: optionId, userId } });
        await tx.pollOption.update({
          where: { id: optionId },
          data: { votesCount: { increment: 1 } },
        });
      }

      return tx.poll.findUniqueOrThrow({
        where: { id: pollId },
        select: {
          id: true,
          options: {
            orderBy: { position: "asc" },
            select: {
              id: true,
              label: true,
              position: true,
              votesCount: true,
              votes: { select: { userId: true } },
            },
          },
        },
      });
    });
  }

  static async findPollOption(optionId: string) {
    return prisma.pollOption.findUnique({
      where: { id: optionId },
      include: { poll: true },
    });
  }

  static async updatePost(
    id: string,
    data: {
      content?: string;
      mediaUrls?: string[];
      visibility?: PostVisibility;
    },
  ) {
    return prisma.post
      .update({
        where: { id },
        data: { ...data, editedAt: new Date() },
        include: {
          author: AUTHOR_SELECT,
          ...ENTITY_INCLUDE,
          originalPost: REPOST_SELECT,
          mediaTags: MEDIA_TAG_INCLUDE,
        },
      })
      .then(hideDeletedAuthor);
  }

  /**
   * Records that `userId` shared `postId` outside the feed (copy link,
   * Facebook, event page). Counted once per (post, user): the
   * feed_post_shares primary key turns a repeat, or a concurrent duplicate,
   * into a no-op, and sharesCount only moves when a row was inserted. One
   * statement, so the two can't drift. Returns whether this call counted and
   * the post's count afterwards.
   */
  static async recordShare(
    postId: string,
    userId: string,
  ): Promise<{ counted: boolean; sharesCount: number }> {
    const [inserted] = await prisma.$queryRaw<{ sharesCount: number }[]>`
      WITH ins AS (
        INSERT INTO "feed_post_shares" ("postId", "userId")
        VALUES (${postId}, ${userId})
        ON CONFLICT DO NOTHING
        RETURNING "postId"
      )
      UPDATE "feed_posts" fp
      SET "sharesCount" = fp."sharesCount" + 1
      FROM ins
      WHERE fp."id" = ins."postId"
      RETURNING fp."sharesCount"
    `;
    if (inserted) return { counted: true, sharesCount: inserted.sharesCount };
    const post = await prisma.post.findUnique({
      where: { id: postId },
      select: { sharesCount: true },
    });
    return { counted: false, sharesCount: post?.sharesCount ?? 0 };
  }

  static async incrementSends(id: string) {
    return prisma.post.update({
      where: { id },
      data: { sendsCount: { increment: 1 } },
    });
  }

  static async incrementReposts(id: string) {
    return prisma.post.update({
      where: { id },
      data: { repostsCount: { increment: 1 } },
    });
  }

  /**
   * Records that `viewerId` saw each of `postIds`, at most once per
   * (post, viewer), and bumps viewsCount only for rows actually inserted.
   * Posts the viewer wrote, archived posts, and posts the viewer isn't
   * allowed to see (same rule as canView) are skipped silently. One
   * statement, so the insert and the counter bump are atomic. Raw SQL so a
   * view doesn't touch Post.updatedAt. Returns the ids that were counted.
   */
  static async recordViews(
    viewerId: string,
    postIds: string[],
  ): Promise<string[]> {
    if (postIds.length === 0) return [];
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      WITH ins AS (
        INSERT INTO "feed_post_views" ("postId", "userId")
        SELECT p."id", ${viewerId}
        FROM "feed_posts" p
        WHERE p."id" IN (${Prisma.join(postIds)})
          AND p."isArchived" = false
          AND p."authorId" <> ${viewerId}
          AND (
            p."visibility" = 'public'
            OR (
              p."visibility" = 'followers'
              AND EXISTS (
                SELECT 1 FROM "follows" f
                WHERE f."followerId" = ${viewerId}
                  AND f."followingId" = p."authorId"
                  AND f."status" = 'accepted'
              )
            )
          )
        ON CONFLICT DO NOTHING
        RETURNING "postId"
      )
      UPDATE "feed_posts" fp
      SET "viewsCount" = fp."viewsCount" + 1
      FROM ins
      WHERE fp."id" = ins."postId"
      RETURNING fp."id"
    `;
    return rows.map((r) => r.id);
  }

  static async deletePost(id: string) {
    return prisma.post.delete({
      where: { id },
    });
  }

  static async countUserPostsToday(authorId: string): Promise<number> {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    return prisma.post.count({
      where: {
        authorId,
        createdAt: { gte: startOfDay },
      },
    });
  }

  static async countUserPosts(authorId: string): Promise<number> {
    return prisma.post.count({ where: { authorId } });
  }

  // `type: null` removes the reaction entirely; otherwise sets/replaces it
  // — one reaction per user per post, so re-reacting with a different emoji
  // swaps the row instead of stacking, matching Facebook's reaction model.
  static async setReaction(
    postId: string,
    userId: string,
    type: ReactionType | null,
  ) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.postLike.findUnique({
        where: { postId_userId: { postId, userId } },
      });

      if (!type) {
        if (!existing) {
          const post = await tx.post.findUniqueOrThrow({
            where: { id: postId },
            select: { likesCount: true },
          });
          return { reaction: null, likesCount: post.likesCount };
        }
        await tx.postLike.delete({
          where: { postId_userId: { postId, userId } },
        });
        const updated = await tx.post.update({
          where: { id: postId },
          data: { likesCount: { decrement: 1 } },
          select: { likesCount: true },
        });
        return { reaction: null, likesCount: Math.max(0, updated.likesCount) };
      }

      if (existing) {
        await tx.postLike.update({
          where: { postId_userId: { postId, userId } },
          data: { type },
        });
        const post = await tx.post.findUniqueOrThrow({
          where: { id: postId },
          select: { likesCount: true },
        });
        return { reaction: type, likesCount: post.likesCount };
      }

      await tx.postLike.create({ data: { postId, userId, type } });
      const updated = await tx.post.update({
        where: { id: postId },
        data: { likesCount: { increment: 1 } },
        select: { likesCount: true },
      });
      return { reaction: type, likesCount: updated.likesCount };
    });
  }

  static async getReactionBreakdown(postId: string) {
    const rows = await prisma.postLike.groupBy({
      by: ["type"],
      where: { postId },
      _count: { type: true },
    });
    return rows.map((r) => ({ type: r.type, count: r._count.type }));
  }

  static async toggleSave(postId: string, userId: string) {
    const existing = await prisma.savedPost.findUnique({
      where: { postId_userId: { postId, userId } },
    });
    if (existing) {
      await prisma.savedPost.delete({
        where: { postId_userId: { postId, userId } },
      });
      return { saved: false };
    }
    await prisma.savedPost.create({ data: { postId, userId } });
    return { saved: true };
  }

  static async findSavedPosts(userId: string, limit = 20, cursor?: string) {
    const saved = await prisma.savedPost.findMany({
      where: { userId },
      take: limit + 1,
      skip: cursor ? 1 : 0,
      cursor: cursor
        ? { postId_userId: { postId: cursor, userId } }
        : undefined,
      orderBy: { createdAt: "desc" },
      include: {
        post: {
          include: {
            author: AUTHOR_SELECT,
            ...ENTITY_INCLUDE,
            originalPost: REPOST_SELECT,
            // The viewer's own reaction, so saved posts carry isLikedByMe and
            // myReaction like the feed list does (BUG-25).
            likes: {
              where: { userId },
              select: { userId: true, type: true },
            },
            shares: { where: { userId }, select: { userId: true } },
          },
        },
      },
    });
    const hasNextPage = saved.length > limit;
    const items = hasNextPage ? saved.slice(0, limit) : saved;
    const nextCursor = hasNextPage ? items[items.length - 1].postId : null;
    const ids = items.map(({ post }) => post.id);
    const [reactionCounts, locations] = await Promise.all([
      FeedRepo.findReactionCounts(ids),
      FeedRepo.findLocations(ids),
    ]);
    const posts = items.map(({ post }) => {
      const { likes, shares, ...rest } = post;
      const myReaction = likes[0];
      return {
        ...hideDeletedAuthor(rest),
        isLikedByMe: !!myReaction,
        isSharedByMe: (shares?.length ?? 0) > 0,
        myReaction: myReaction?.type ?? null,
        reactionCounts: reactionCounts.get(post.id) ?? [],
        location: locations.get(post.id) ?? null,
      };
    });
    return { posts, nextCursor };
  }

  static async hidePost(postId: string, userId: string) {
    await prisma.hiddenPost.upsert({
      where: { postId_userId: { postId, userId } },
      create: { postId, userId },
      update: {},
    });
  }

  static async findComments(
    postId: string,
    limit = 50,
    cursor?: string,
    viewerId?: string,
  ) {
    const comments = await prisma.postComment.findMany({
      // Top-level only — replies come nested below, one level, same as
      // Facebook/Messenger rather than a full arbitrary-depth thread.
      where: { postId, parentId: null },
      take: limit,
      skip: cursor ? 1 : 0,
      cursor: cursor ? { id: cursor } : undefined,
      orderBy: { createdAt: "asc" },
      include: {
        author: COMMENT_AUTHOR_SELECT,
        replies: {
          orderBy: { createdAt: "asc" },
          include: {
            author: COMMENT_AUTHOR_SELECT,
            ...(viewerId
              ? {
                  likes: {
                    where: { userId: viewerId },
                    select: { type: true },
                  },
                }
              : {}),
          },
        },
        ...(viewerId
          ? { likes: { where: { userId: viewerId }, select: { type: true } } }
          : {}),
      },
    });

    // `isLikedByMe` stays for older clients (mobile) that only know a
    // heart; `myReaction` is which of the six the viewer picked.
    function withLikeFlag<
      T extends { likes?: { type: ReactionType }[] | null },
    >(c: T) {
      const myReaction = viewerId ? (c.likes?.[0]?.type ?? null) : null;
      const { likes: _likes, ...rest } = c;
      return { ...rest, isLikedByMe: myReaction !== null, myReaction };
    }

    return comments.map((c) => ({
      ...withAuthorCard(withLikeFlag(c)),
      replies: c.replies.map((r) => withAuthorCard(withLikeFlag(r))),
    }));
  }

  static async createComment(
    postId: string,
    authorId: string,
    content: string,
    parentId?: string,
    voice?: {
      voiceUrl: string;
      voiceDurationMs: number;
      voiceWaveform: number[];
    },
  ) {
    return prisma.$transaction(async (tx) => {
      const comment = await tx.postComment.create({
        data: { postId, authorId, content, parentId, ...voice },
        include: { author: COMMENT_AUTHOR_SELECT },
      });

      await tx.post.update({
        where: { id: postId },
        data: { commentsCount: { increment: 1 } },
      });

      return withAuthorCard(comment);
    });
  }

  /** The post's comment counter as stored and who may see the post, or null
   * if the post is gone. */
  static async findCommentsCount(postId: string) {
    return prisma.post.findUnique({
      where: { id: postId },
      select: { commentsCount: true, visibility: true },
    });
  }

  static async countComments(postId: string) {
    const [all, voice] = await Promise.all([
      prisma.postComment.count({ where: { postId } }),
      prisma.postComment.count({
        where: { postId, voiceUrl: { not: null } },
      }),
    ]);
    return { all, voice, text: all - voice };
  }

  /** Which of these comments the post's author reacted to. */
  static async commentsReactedBy(userId: string, commentIds: string[]) {
    const rows = await prisma.commentLike.findMany({
      where: { userId, commentId: { in: commentIds } },
      select: { commentId: true },
    });
    return new Set(rows.map((r) => r.commentId));
  }

  static async findCommentById(id: string) {
    return prisma.postComment.findUnique({
      where: { id },
    });
  }

  static async updateComment(id: string, content: string) {
    return prisma.postComment
      .update({
        where: { id },
        data: { content },
        include: { author: COMMENT_AUTHOR_SELECT },
      })
      .then(withAuthorCard);
  }

  static async deleteComment(id: string) {
    return prisma.$transaction(async (tx) => {
      // A top-level comment's replies cascade at the DB level (onDelete:
      // Cascade on parentId), but commentsCount is a manual counter, so
      // deleting a parent must also account for however many replies just
      // went with it.
      const replyCount = await tx.postComment.count({
        where: { parentId: id },
      });
      const comment = await tx.postComment.delete({
        where: { id },
      });

      await tx.post.update({
        where: { id: comment.postId },
        data: { commentsCount: { decrement: 1 + replyCount } },
      });

      return comment;
    });
  }

  // Same model as setReaction on a post: `type: null` removes the viewer's
  // reaction; otherwise it is set or swapped, one per user per comment.
  // `likesCount` stays the total number of reactions; `previous` is what the
  // viewer had, read in the same transaction (so a double click can't both
  // look like a first reaction).
  static async setCommentReaction(
    commentId: string,
    userId: string,
    type: ReactionType | null,
  ) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.commentLike.findUnique({
        where: { commentId_userId: { commentId, userId } },
      });

      if (!type) {
        if (!existing) {
          const comment = await tx.postComment.findUniqueOrThrow({
            where: { id: commentId },
            select: { likesCount: true },
          });
          return {
            reaction: null,
            previous: null,
            likesCount: comment.likesCount,
          };
        }
        await tx.commentLike.delete({
          where: { commentId_userId: { commentId, userId } },
        });
        const updated = await tx.postComment.update({
          where: { id: commentId },
          data: { likesCount: { decrement: 1 } },
          select: { likesCount: true },
        });
        return {
          reaction: null,
          previous: existing.type,
          likesCount: Math.max(0, updated.likesCount),
        };
      }

      if (existing) {
        await tx.commentLike.update({
          where: { commentId_userId: { commentId, userId } },
          data: { type },
        });
        const comment = await tx.postComment.findUniqueOrThrow({
          where: { id: commentId },
          select: { likesCount: true },
        });
        return {
          reaction: type,
          previous: existing.type,
          likesCount: comment.likesCount,
        };
      }

      await tx.commentLike.create({ data: { commentId, userId, type } });
      const updated = await tx.postComment.update({
        where: { id: commentId },
        data: { likesCount: { increment: 1 } },
        select: { likesCount: true },
      });
      return { reaction: type, previous: null, likesCount: updated.likesCount };
    });
  }

  /** The viewer's reaction on a comment, or null. */
  static async findCommentReaction(commentId: string, userId: string) {
    const row = await prisma.commentLike.findUnique({
      where: { commentId_userId: { commentId, userId } },
      select: { type: true },
    });
    return row?.type ?? null;
  }

  // @mention autocomplete — plain prefix match on name/username, capped
  // small since this backs a live-typing dropdown, not a search page.
  static async searchMentionCandidates(query: string, limit = 8) {
    return prisma.user.findMany({
      where: {
        OR: [
          { name: { startsWith: query, mode: "insensitive" } },
          { username: { startsWith: query, mode: "insensitive" } },
        ],
      },
      select: { id: true, name: true, username: true, imgId: true },
      take: limit,
    });
  }

  static async createMediaTag(
    postId: string,
    data: { mediaUrl: string; userId: string; x: number; y: number },
  ) {
    return prisma.postMediaTag
      .create({
        data: { postId, ...data },
        include: MEDIA_TAG_INCLUDE.include,
      })
      .then((tag) => ({ ...tag, user: userCard(tag.user) }));
  }

  static async findMediaTagById(id: string) {
    return prisma.postMediaTag.findUnique({ where: { id } });
  }

  static async deleteMediaTag(id: string) {
    return prisma.postMediaTag.delete({ where: { id } });
  }
}
