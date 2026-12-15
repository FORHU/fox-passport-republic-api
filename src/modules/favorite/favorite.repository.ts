import type { Favorite } from "@prisma/client";
import { prisma } from "../../utils/prisma";

export default class FavoriteRepo {
  // TOGGLE
  static async toggleFavorite(userId: string, targetId: string, type: string) {
    const where = {
      userId: String(userId),
      entityId: String(targetId),
      entityType: String(type),
    };

    const existing = await prisma.favorite.findFirst({ where });

    if (existing) {
      await prisma.favorite.delete({ where: { id: existing.id } });
      return { added: false };
    } else {
      await prisma.favorite.create({
        data: {
          userId: String(userId),
          entityId: String(targetId),
          entityType: String(type),
        },
      });
      return { added: true };
    }
  }

  // ADD (idempotent): the existing row when there is one, else a new one.
  // An upsert on the (user, type, item) key, so two adds at once - a double
  // click, or two devices - still leave one row. Returns the row in the same
  // shape as a `getUserFavorites` entry, so the client can show the saved
  // card at once instead of a blank placeholder.
  static async addFavorite(userId: string, targetId: string, type: string) {
    const key = {
      userId: String(userId),
      entityId: String(targetId),
      entityType: String(type),
    };

    const where = { userId_entityType_entityId: key };
    let row: Favorite;
    try {
      row = await prisma.favorite.upsert({ where, create: key, update: {} });
    } catch (e) {
      // Prisma runs this upsert as a read then an insert, so an add racing
      // this one can insert first (api#759): its row is the one to return.
      if ((e as { code?: string } | null)?.code !== "P2002") throw e;
      row = await prisma.favorite.findUniqueOrThrow({ where });
    }
    const [favorite] = await FavoriteRepo.hydrate([row]);
    return { added: true, favorite };
  }

  static async userExists(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: String(userId) },
      select: { id: true },
    });
    return !!user;
  }

  // LIST USER FAVORITES
  //
  // `entityId`/`entityType` are a polymorphic reference (a favorite can point
  // at a Venue, an EventTemplate or a Foxer's User), not a Prisma relation —
  // `include` can't join across that, so the previous `include: {}` here never returned
  // anything for `venue`/`event`. The target listings are batch-fetched by
  // id below and merged back in, and the Prisma field names are mapped to
  // `targetId`/`type` to match what every frontend consumer of this
  // endpoint already reads (`f.targetId`, `f.type`).
  static async getUserFavorites(userId: string) {
    const favorites = await prisma.favorite.findMany({
      where: { userId: String(userId) },
      orderBy: { createdAt: "desc" },
    });
    return FavoriteRepo.hydrate(favorites);
  }

  /** Favourite rows with the card data of what each one points at. */
  static async hydrate(favorites: Favorite[]) {
    if (favorites.length === 0) return [];

    const venueIds = favorites
      .filter((f) => f.entityType === "venue")
      .map((f) => f.entityId);
    const eventIds = favorites
      .filter((f) => f.entityType === "event")
      .map((f) => f.entityId);
    const foxerIds = favorites
      .filter((f) => f.entityType === "foxer")
      .map((f) => f.entityId);

    const [venues, templates, foxers] = await Promise.all([
      venueIds.length
        ? prisma.venue.findMany({
            where: { id: { in: venueIds } },
            include: { images: { take: 1 } },
          })
        : Promise.resolve([]),
      eventIds.length
        ? prisma.eventTemplate.findMany({
            where: { id: { in: eventIds } },
            include: {
              images: { take: 1 },
              templateVenues: { include: { venue: true } },
            },
          })
        : Promise.resolve([]),
      // Public card fields only: a favourite never exposes a Foxer's email.
      foxerIds.length
        ? prisma.user.findMany({
            where: { id: { in: foxerIds } },
            select: {
              id: true,
              name: true,
              imgId: true,
              city: true,
              state: true,
              roleType: true,
            },
          })
        : Promise.resolve([]),
    ]);

    const venueById = new Map(venues.map((v) => [v.id, v]));
    const templateById = new Map(templates.map((t) => [t.id, t]));
    const foxerById = new Map(foxers.map((u) => [u.id, u]));

    return favorites.map((f) => {
      const base = {
        id: f.id,
        targetId: f.entityId,
        type: f.entityType,
        createdAt: f.createdAt,
      };

      if (f.entityType === "venue") {
        const venue = venueById.get(f.entityId);
        return {
          ...base,
          venue: venue
            ? {
                id: venue.id,
                name: venue.name,
                city: venue.city,
                state: venue.state,
                price: venue.price,
                billingRate: venue.billingRate,
                images: venue.images,
              }
            : undefined,
        };
      }

      if (f.entityType === "event") {
        const template = templateById.get(f.entityId);
        return {
          ...base,
          event: template
            ? {
                id: template.id,
                name: template.name,
                city: template.targetCity,
                state: template.targetState,
                price: template.templateVenues[0]?.venue?.price ?? null,
                images: template.images,
              }
            : undefined,
        };
      }

      if (f.entityType === "foxer") {
        return { ...base, foxer: foxerById.get(f.entityId) };
      }

      return base;
    });
  }

  // CHECK
  static async isFavorite(userId: string, targetId: string, type: string) {
    const where = {
      userId: String(userId),
      entityId: String(targetId),
      entityType: String(type),
    };

    const favorite = await prisma.favorite.findFirst({ where });
    return !!favorite;
  }

  // REMOVE BY ID - only the caller's own favourite. Returns how many rows
  // went (0 when the id is someone else's, or gone).
  static async removeFavorite(id: string, userId: string) {
    const { count } = await prisma.favorite.deleteMany({
      where: { id: String(id), userId: String(userId) },
    });
    return count;
  }

  // REMOVE BY LISTING
  static async removeFavoriteByListing(
    userId: string,
    targetId: string,
    type: string,
  ) {
    const where = {
      userId: String(userId),
      entityId: String(targetId),
      entityType: String(type),
    };

    return prisma.favorite.deleteMany({ where });
  }
}
