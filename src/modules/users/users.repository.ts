import { randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { userCache } from "../../utils/cache-namespaces";
import { SystemRole, RoleType } from "@prisma/client";
import { totalPages } from "../../utils/pagination";
import {
  cityNeedle,
  eventCategoriesMatching,
  roleTypesMatching,
} from "../../utils/search-terms";

export default class UsersRepo {
  /**
   * Retires the cached user reads - the foxer listings, the public profiles
   * and the foxer stats. See `cache-namespaces.ts` for the one write that
   * deliberately does not do this.
   */
  private static async retiring<T>(write: Promise<T>): Promise<T> {
    const result = await write;
    await userCache.invalidateAll();
    return result;
  }

  /**
   * The admin citizen directory's filter. A search matches name, email and
   * username, and also any role it names - searching "investor" used to
   * return only people with "investor" in their name or email, not the
   * investors themselves.
   */
  static buildDirectoryWhere(
    roleTypes?: RoleType[],
    search?: string,
  ): Prisma.UserWhereInput {
    const searchedRoles = search ? roleTypesMatching(search) : [];
    return {
      ...(roleTypes && roleTypes.length > 0
        ? { roleType: { hasSome: roleTypes } }
        : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: "insensitive" } },
              { email: { contains: search, mode: "insensitive" } },
              { username: { contains: search, mode: "insensitive" } },
              ...(searchedRoles.length > 0
                ? [{ roleType: { hasSome: searchedRoles } }]
                : []),
            ],
          }
        : {}),
    };
  }

  // READ ALL (optionally filtered by roleType)
  static async getAllUsers(
    roleTypes?: RoleType[],
    page = 1,
    limit = 20,
    search?: string,
  ) {
    const where = UsersRepo.buildDirectoryWhere(roleTypes, search);

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: {
          id: true,
          email: true,
          username: true,
          name: true,
          imgId: true,
          systemRole: true,
          roleType: true,
          createdAt: true,
        },
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.user.count({ where }),
    ]);

    return { users, total };
  }

  // Compute avgRating + reviewCount for the listing ids already loaded with a
  // profile. Foxer search cards use attachFoxerListRatings below because their
  // visible listing preview is deliberately limited to three per kind.
  private static async attachRatings<
    T extends {
      id: string;
      services: { id: string }[];
      assets?: { id: string }[];
      venues?: { id: string }[];
    },
  >(
    foxers: T[],
  ): Promise<(T & { avgRating: number | null; reviewCount: number })[]> {
    const allEntityIds = foxers.flatMap((f) => [
      ...f.services.map((s) => s.id),
      ...(f.assets ?? []).map((a) => a.id),
      ...(f.venues ?? []).map((v) => v.id),
    ]);

    if (allEntityIds.length === 0) {
      return foxers.map((f) => ({ ...f, avgRating: null, reviewCount: 0 }));
    }

    const groups = await prisma.review.groupBy({
      by: ["entityId"],
      where: { entityId: { in: allEntityIds } },
      _avg: { rating: true },
      _count: { id: true },
    });

    const byEntity = new Map(groups.map((g) => [g.entityId, g]));

    return foxers.map((f) => {
      const ids = [
        ...f.services.map((s) => s.id),
        ...(f.assets ?? []).map((a) => a.id),
        ...(f.venues ?? []).map((v) => v.id),
      ];
      const hit = ids
        .map((id) => byEntity.get(id))
        .filter(Boolean) as typeof groups;
      const reviewCount = hit.reduce((sum, g) => sum + g._count.id, 0);
      const weightedSum = hit.reduce(
        (sum, g) => sum + (g._avg.rating ?? 0) * g._count.id,
        0,
      );
      const avgRating = reviewCount > 0 ? weightedSum / reviewCount : null;
      return { ...f, avgRating, reviewCount };
    });
  }

  /**
   * Ratings for search cards cover every listing owned by each Foxer, not
   * only the three listings included in each card. The listing id reads are
   * batched by kind, followed by one aggregate query: query count is constant
   * for the page, rather than one query per Foxer.
   */
  static async attachFoxerListRatings<
    T extends {
      id: string;
      services: { id: string }[];
      assets: { id: string }[];
      venues: { id: string }[];
    },
  >(
    foxers: T[],
  ): Promise<(T & { avgRating: number | null; reviewCount: number })[]> {
    if (foxers.length === 0) return [];

    const ownerIds = foxers.map((foxer) => foxer.id);
    const [services, assets, venues] = await Promise.all([
      prisma.service.findMany({
        where: { ownerId: { in: ownerIds } },
        select: { id: true, ownerId: true },
      }),
      prisma.asset.findMany({
        where: { ownerId: { in: ownerIds } },
        select: { id: true, ownerId: true },
      }),
      prisma.venue.findMany({
        where: { mayorId: { in: ownerIds } },
        select: { id: true, mayorId: true },
      }),
    ]);
    const idsByOwner = new Map(ownerIds.map((id) => [id, [] as string[]]));
    for (const listing of [...services, ...assets]) {
      idsByOwner.get(listing.ownerId)?.push(listing.id);
    }
    for (const venue of venues) {
      idsByOwner.get(venue.mayorId)?.push(venue.id);
    }
    const allEntityIds = [...idsByOwner.values()].flat();
    const groups = allEntityIds.length
      ? await prisma.review.groupBy({
          by: ["entityId"],
          where: { entityId: { in: allEntityIds } },
          _avg: { rating: true },
          _count: { id: true },
        })
      : [];
    const byEntity = new Map(groups.map((group) => [group.entityId, group]));

    return foxers.map((foxer) => {
      const hits = (idsByOwner.get(foxer.id) ?? [])
        .map((id) => byEntity.get(id))
        .filter((group): group is (typeof groups)[number] => Boolean(group));
      const reviewCount = hits.reduce((sum, group) => sum + group._count.id, 0);
      const weightedSum = hits.reduce(
        (sum, group) => sum + (group._avg.rating ?? 0) * group._count.id,
        0,
      );
      return {
        ...foxer,
        avgRating: reviewCount > 0 ? weightedSum / reviewCount : null,
        reviewCount,
      };
    });
  }

  // Shared where-clause builder for foxer listing + count
  static buildFoxerWhere(
    roleTypes?: RoleType[],
    specialization?: string,
    city?: string,
    maxPrice?: number,
    search?: string,
  ) {
    const allFoxerRoles: RoleType[] = [
      "providerFoxer",
      "eventFoxer",
      "venueFoxer",
    ];
    const deletableItemWhere = {
      status: "available" as const,
      deletedAt: null,
      price: { lte: maxPrice },
    };
    const venueItemWhere = {
      status: "available" as const,
      price: { lte: maxPrice },
    };
    const cityCore = cityNeedle(city);
    const term = search?.trim();
    const termCity = cityNeedle(term);
    const termCategories = eventCategoriesMatching(term);
    // The search box is "search anything": a name, a city or a kind of event.
    const searchWhere = term
      ? {
          OR: [
            { name: { contains: term, mode: "insensitive" as const } },
            { username: { contains: term, mode: "insensitive" as const } },
            ...(termCity
              ? [{ city: { contains: termCity, mode: "insensitive" as const } }]
              : []),
            ...(termCategories.length > 0
              ? [
                  {
                    foxerSpecializations: {
                      some: { category: { in: termCategories } },
                    },
                  },
                ]
              : []),
          ],
        }
      : undefined;
    const priceWhere =
      maxPrice !== undefined
        ? {
            OR: [
              { services: { some: deletableItemWhere } },
              { assets: { some: deletableItemWhere } },
              { venues: { some: venueItemWhere } },
            ],
          }
        : undefined;
    // Both are ORs, so they go under AND rather than overwriting each other.
    const anyOf = [searchWhere, priceWhere].filter(
      (w): w is NonNullable<typeof w> => w !== undefined,
    );
    return {
      roleType:
        roleTypes && roleTypes.length > 0
          ? { hasSome: roleTypes }
          : { hasSome: allFoxerRoles },
      ...(specialization
        ? {
            foxerSpecializations: {
              some: {
                category: specialization,
                ...(roleTypes && roleTypes.length > 0
                  ? { roleType: { in: roleTypes } }
                  : {}),
              },
            },
          }
        : {}),
      ...(cityCore
        ? { city: { contains: cityCore, mode: "insensitive" as const } }
        : {}),
      ...(anyOf.length > 0 ? { AND: anyOf } : {}),
    };
  }

  // READ FOXERS — public listing for the landing page (with total for pagination)
  static async findFoxers(
    limit = 9,
    page = 1,
    roleTypes?: RoleType[],
    specialization?: string,
    city?: string,
    maxPrice?: number,
    search?: string,
  ) {
    const skip = (page - 1) * limit;
    const where = this.buildFoxerWhere(
      roleTypes,
      specialization,
      city,
      maxPrice,
      search,
    );
    const priceCap = maxPrice !== undefined ? { lte: maxPrice } : undefined;
    const [foxers, total] = await Promise.all([
      prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          imgId: true,
          city: true,
          state: true,
          roleType: true,
          createdAt: true,
          foxerSpecializations: {
            select: { roleType: true, category: true, source: true },
            orderBy: { source: "asc" },
          },
          services: {
            where: {
              status: "available",
              deletedAt: null,
              ...(priceCap ? { price: priceCap } : {}),
            },
            take: 3,
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              name: true,
              category: true,
              price: true,
              billingRate: true,
              tags: true,
              description: true,
              images: { take: 1, select: { url: true } },
            },
          },
          assets: {
            where: {
              status: "available",
              deletedAt: null,
              ...(priceCap ? { price: priceCap } : {}),
            },
            take: 3,
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              name: true,
              category: true,
              price: true,
              billingRate: true,
              description: true,
              images: { take: 1, select: { url: true } },
            },
          },
          venues: {
            where: {
              status: "available",
              ...(priceCap ? { price: priceCap } : {}),
            },
            take: 3,
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              name: true,
              category: true,
              price: true,
              billingRate: true,
              description: true,
              city: true,
              capacity: true,
              images: { take: 1, select: { url: true } },
            },
          },
          eventTemplates: {
            where: { isPublic: true },
            take: 3,
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              name: true,
              category: true,
              description: true,
              images: { take: 1, select: { url: true } },
            },
          },
        },
        take: limit,
        skip,
        orderBy: { createdAt: "desc" },
      }),
      prisma.user.count({ where }),
    ]);
    return { foxers, total, totalPages: totalPages(total, limit) };
  }

  // READ SINGLE FOXER with services + event templates (public profile)
  static async findFoxerById(id: string) {
    const foxer = await prisma.user.findFirst({
      where: {
        id,
        roleType: {
          hasSome: ["providerFoxer", "eventFoxer", "venueFoxer"] as RoleType[],
        },
      },
      select: {
        id: true,
        name: true,
        imgId: true,
        city: true,
        state: true,
        roleType: true,
        identityVerifiedAt: true,
        createdAt: true,
        services: {
          where: { status: "available", deletedAt: null },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            name: true,
            category: true,
            price: true,
            billingRate: true,
            tags: true,
            description: true,
            images: { take: 3, select: { url: true } },
          },
        },
        assets: {
          where: { status: "available", deletedAt: null },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            name: true,
            category: true,
            price: true,
            billingRate: true,
            description: true,
            images: { take: 3, select: { url: true } },
          },
        },
        venues: {
          where: { status: "available" },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            name: true,
            category: true,
            price: true,
            billingRate: true,
            description: true,
            city: true,
            capacity: true,
            images: { take: 3, select: { url: true } },
          },
        },
        foxerSpecializations: {
          select: { roleType: true, category: true, source: true },
          orderBy: { source: "asc" },
        },
        eventTemplates: {
          where: { isPublic: true },
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            name: true,
            description: true,
            category: true,
            targetCity: true,
            targetState: true,
            images: { take: 3, select: { url: true } },
          },
        },
      },
    });
    if (!foxer) return null;
    const [enriched] = await UsersRepo.attachRatings([foxer]);
    return enriched;
  }

  // READ ONE
  /**
   * Explicit field list, not a bare row.
   *
   * The client omits `password` globally, but a bare `findUnique` still returns
   * every other scalar — phone, address, Stripe customer and account ids — and
   * this feeds a profile lookup that has no business publishing any of them.
   * Adding a field here should be a deliberate decision, which is what an
   * allow-list forces.
   */
  // [MIGRATION-FLAG: Stage 3 Switch] Read lastActiveAt from userActivity with fallback to legacy user.lastActiveAt
  static async getLastActiveAt(id: string) {
    const activity = await prisma.userActivity.findUnique({
      where: { userId: id },
      select: { lastActiveAt: true },
    });
    if (activity?.lastActiveAt) {
      return activity.lastActiveAt;
    }
    const user = await prisma.user.findUnique({
      where: { id },
      select: { lastActiveAt: true },
    });
    return user?.lastActiveAt ?? null;
  }

  // [MIGRATION-FLAG: Stage 3 Switch] Read user with profile relation and map fields for backwards compatibility
  static async findUserById(id: string) {
    const user = await prisma.user.findUnique({
      where: { id: String(id) },
      select: {
        id: true,
        name: true,
        username: true,
        email: true,
        imgId: true,
        city: true,
        state: true,
        country: true,
        systemRole: true,
        roleType: true,
        isEmailVerified: true,
        createdAt: true,
        profile: {
          select: {
            imgId: true,
            city: true,
            state: true,
            country: true,
          },
        },
      },
    });

    if (!user) return null;

    return {
      id: user.id,
      name: user.name,
      username: user.username,
      email: user.email,
      imgId: user.profile?.imgId ?? user.imgId,
      city: user.profile?.city ?? user.city,
      state: user.profile?.state ?? user.state,
      country: user.profile?.country ?? user.country,
      systemRole: user.systemRole,
      roleType: user.roleType,
      isEmailVerified: user.isEmailVerified,
      createdAt: user.createdAt,
    };
  }

  // READ BY EMAIL
  static async getUserByEmail(email: string) {
    return prisma.user.findUnique({
      where: { email: email.trim().toLowerCase() },
    });
  }

  // CREATE (username MUST be required)
  /**
   * `data.password` is the already-hashed password. It goes onto a Better Auth
   * credential account, the only place email sign-in reads it (api#368); the
   * `users` row gets no copy. The account is written with the user, so one
   * can't exist without the other.
   *
   * Creating a user here is an admin vouching for the address, so it is
   * stored verified: `requireEmailVerification` would otherwise answer 403
   * `EMAIL_NOT_VERIFIED` and no verification email is sent from this path.
   */
  static async createUser(data: {
    email: string;
    username: string;
    password: string;
    role?: SystemRole;
    name: string;
  }) {
    const { password, ...fields } = data;
    // A credential account's accountId is the user's own id, as Better Auth
    // writes it, so the id is fixed up front instead of read back.
    const id = randomUUID();
    return this.retiring(
      prisma.user.create({
        data: {
          ...fields,
          id,
          // Better Auth looks a user up by the lowercased email: one stored
          // with capitals could never sign in (BUG-22).
          email: data.email.trim().toLowerCase(),
          isEmailVerified: true,
          accounts: {
            create: {
              accountId: id,
              providerId: "credential",
              password,
            },
          },
          profile: {
            create: {},
          },
          settings: {
            create: {},
          },
          activity: {
            create: {
              lastActiveAt: new Date(),
              lastSeenAt: null,
            },
          },
          updatedAt: new Date(),
        },
        select: {
          id: true,
          email: true,
          username: true,
          name: true,
          systemRole: true,
          roleType: true,
          createdAt: true,
        },
      }),
    );
  }

  // UPDATE (fields optional)
  /**
   * `data.password` is the already-hashed password. It is written to the
   * Better Auth credential account, the only place email sign-in reads it
   * (api#368), and nowhere on the `users` row. A user with no credential
   * account yet (a Google-only one) gets one, so the password works.
   */
  static async updateUser(
    id: string,
    data: Partial<{
      email: string;
      username: string;
      password: string;
      systemRole: SystemRole;
      name: string;
      isActive: boolean;
    }>,
  ) {
    const credential =
      data.password !== undefined
        ? await prisma.account.findFirst({
            where: { userId: String(id), providerId: "credential" },
            select: { id: true },
          })
        : null;

    const updateData: Prisma.UserUpdateInput = {
      ...(data.email !== undefined && {
        email: data.email.trim().toLowerCase(),
      }),
      ...(data.username !== undefined && { username: data.username }),
      ...(data.name !== undefined && { name: data.name }),
      ...(data.systemRole !== undefined && { systemRole: data.systemRole }),
      ...(data.isActive !== undefined && { isActive: data.isActive }),
      ...(data.password !== undefined && {
        accounts: credential
          ? {
              update: {
                where: { id: credential.id },
                data: { password: data.password },
              },
            }
          : {
              create: {
                accountId: String(id),
                providerId: "credential",
                password: data.password,
              },
            },
      }),
    };

    return this.retiring(
      prisma.user.update({
        where: { id: String(id) },
        data: updateData,
        select: {
          id: true,
          email: true,
          username: true,
          name: true,
          createdAt: true,
        },
      }),
    );
  }

  // FOXER STATS — bookings + revenue + avg rating for owned services/assets
  static async getFoxerStats(userId: string) {
    const [serviceAgg, assetAgg, eventBookingAgg, userItems] =
      await Promise.all([
        prisma.serviceBooking.aggregate({
          where: {
            service: { ownerId: userId },
            status: { in: ["confirmed", "active", "completed"] },
          },
          _count: { id: true },
          _sum: { totalAmount: true },
        }),
        prisma.assetBooking.aggregate({
          where: {
            asset: { ownerId: userId },
            status: { in: ["confirmed", "active", "completed"] },
          },
          _count: { id: true },
          _sum: { totalAmount: true },
        }),
        prisma.booking.aggregate({
          where: {
            event: { organizerId: userId },
            status: { in: ["confirmed", "completed"] },
          },
          _count: { id: true },
          _sum: { totalAmount: true },
        }),
        prisma.user.findUnique({
          where: { id: userId },
          select: {
            services: { select: { id: true } },
            assets: { select: { id: true } },
          },
        }),
      ]);

    const entityIds = [
      ...(userItems?.services.map((s) => s.id) ?? []),
      ...(userItems?.assets.map((a) => a.id) ?? []),
    ];

    const reviewAgg =
      entityIds.length > 0
        ? await prisma.review.aggregate({
            where: { entityId: { in: entityIds } },
            _avg: { rating: true },
          })
        : { _avg: { rating: null } };

    return {
      totalBookings:
        (serviceAgg._count.id ?? 0) +
        (assetAgg._count.id ?? 0) +
        (eventBookingAgg._count.id ?? 0),
      totalRevenue: new Prisma.Decimal(serviceAgg._sum.totalAmount ?? 0)
        .add(assetAgg._sum.totalAmount ?? 0)
        .add(eventBookingAgg._sum.totalAmount ?? 0),
      rating: reviewAgg._avg.rating,
    };
  }

  // DELETE
  static async deleteUser(id: string) {
    return this.retiring(
      prisma.$transaction([
        prisma.roleRequest.updateMany({
          where: { reviewedBy: id },
          data: { reviewedBy: null },
        }),
        prisma.identityVerification.updateMany({
          where: { reviewedBy: id },
          data: { reviewedBy: null },
        }),
        prisma.report.updateMany({
          where: { resolvedById: id },
          data: { resolvedById: null },
        }),
        prisma.venueEventFoxerAffiliation.updateMany({
          where: { reviewedById: id },
          data: { reviewedById: null },
        }),
        prisma.appointment.updateMany({
          where: { endedById: id },
          data: { endedById: null },
        }),
        prisma.bookingAttendee.updateMany({
          where: { invitedById: id },
          data: { invitedById: null },
        }),
        prisma.file.updateMany({
          where: { uploadedBy: id },
          data: { uploadedBy: null },
        }),
        prisma.bookingEditRequest.updateMany({
          where: { respondedById: id },
          data: { respondedById: null },
        }),
        prisma.eventServiceBid.deleteMany({
          where: { providerId: id },
        }),
        prisma.eventAssetBid.deleteMany({
          where: { providerId: id },
        }),
        prisma.bookingEditRequest.deleteMany({
          where: { requestedById: id },
        }),
        prisma.user.delete({
          where: { id: String(id) },
        }),
      ]),
    );
  }

  /**
   * A profile's latest posts as `viewerId` may see them (api#427), with the
   * viewer's own reaction on each, and how many such posts there are. Kept
   * out of findPublicCitizenProfile because that result is cached per
   * profile, not per viewer. Same visibility rule as the feed
   * (FeedRepo.buildFeedWhere / canView): public posts for everyone,
   * "followers" posts for accepted followers, everything for the author.
   */
  static async findProfilePosts(authorId: string, viewerId?: string) {
    const visibility: Prisma.PostWhereInput[] = [{ visibility: "public" }];
    if (viewerId === authorId) {
      visibility.push({ authorId });
    } else if (viewerId) {
      const follow = await prisma.follow.findUnique({
        where: {
          followerId_followingId: {
            followerId: viewerId,
            followingId: authorId,
          },
        },
        select: { status: true },
      });
      if (follow?.status === "accepted") {
        visibility.push({ visibility: "followers" });
      }
    }
    const where: Prisma.PostWhereInput = {
      authorId,
      isArchived: false,
      OR: visibility,
    };

    const [posts, count] = await Promise.all([
      prisma.post.findMany({
        where,
        take: 10,
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          type: true,
          tab: true,
          content: true,
          mediaUrls: true,
          createdAt: true,
          likesCount: true,
          commentsCount: true,
          sharesCount: true,
          sendsCount: true,
          repostsCount: true,
          viewsCount: true,
          venue: {
            select: {
              id: true,
              name: true,
              city: true,
              stampIconUrl: true,
            },
          },
          asset: {
            select: {
              id: true,
              name: true,
              category: true,
            },
          },
          service: {
            select: {
              id: true,
              name: true,
              category: true,
            },
          },
          stamp: {
            select: {
              id: true,
              eventName: true,
            },
          },
          likes: viewerId
            ? { where: { userId: viewerId }, select: { type: true } }
            : false,
        },
      }),
      prisma.post.count({ where }),
    ]);

    return {
      count,
      posts: posts.map(({ likes, ...post }) => {
        const myReaction = viewerId ? (likes?.[0]?.type ?? null) : null;
        return { ...post, isLikedByMe: myReaction !== null, myReaction };
      }),
    };
  }

  // READ PUBLIC CITIZEN PROFILE (for /user/:id or author popovers)
  // [MIGRATION-FLAG: Stage 3 Switch] Read user with profile relation, map profile fields
  static async findPublicCitizenProfile(idOrUsername: string) {
    const user = await prisma.user.findFirst({
      where: {
        OR: [{ id: idOrUsername }, { username: idOrUsername }],
        // A deleted account has no public profile, by id either (D3).
        deletedAt: null,
      },
      select: {
        id: true,
        name: true,
        username: true,
        imgId: true,
        bio: true,
        socialLinks: true,
        city: true,
        state: true,
        country: true,
        profile: {
          select: {
            imgId: true,
            city: true,
            state: true,
            country: true,
          },
        },
        roleType: true,
        // Not `systemRole`: a public page has no use for it, and it would
        // tell anyone which accounts are the admins.
        identityVerifiedAt: true,
        createdAt: true,
        foxerSpecializations: {
          select: {
            id: true,
            roleType: true,
            category: true,
            source: true,
          },
        },
        passport: {
          select: {
            id: true,
            perks: true,
            paths: { select: { path: true } },
            stamps: {
              orderBy: { createdAt: "desc" },
              select: {
                id: true,
                eventName: true,
                eventDate: true,
                location: true,
                venueId: true,
                eventId: true,
                placeId: true,
                locationType: true,
                locationName: true,
                locationCity: true,
                imageUrl: true,
                createdAt: true,
                venue: {
                  select: {
                    id: true,
                    name: true,
                    city: true,
                    stampIconUrl: true,
                    images: { take: 1, select: { url: true } },
                  },
                },
              },
            },
            userBadges: {
              orderBy: { earnedAt: "desc" },
              select: {
                id: true,
                earnedAt: true,
                badge: {
                  select: {
                    id: true,
                    name: true,
                    description: true,
                    icon: true,
                    color: true,
                    rarity: true,
                  },
                },
              },
            },
          },
        },
        venues: {
          where: { status: "available" },
          take: 6,
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            name: true,
            category: true,
            price: true,
            billingRate: true,
            city: true,
            stampIconUrl: true,
            images: { take: 1, select: { url: true } },
          },
        },
        assets: {
          where: { status: "available", deletedAt: null },
          take: 6,
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            name: true,
            category: true,
            price: true,
            billingRate: true,
            images: { take: 1, select: { url: true } },
          },
        },
        services: {
          where: { status: "available", deletedAt: null },
          take: 6,
          orderBy: { createdAt: "desc" },
          select: {
            id: true,
            name: true,
            category: true,
            price: true,
            billingRate: true,
            images: { take: 1, select: { url: true } },
          },
        },
        _count: {
          select: {
            organizedEvents: true,
            bookings: true,
          },
        },
      },
    });

    if (!user) return null;

    return {
      ...user,
      imgId: user.profile?.imgId ?? user.imgId,
      city: user.profile?.city ?? user.city,
      state: user.profile?.state ?? user.state,
      country: user.profile?.country ?? user.country,
    };
  }
}
