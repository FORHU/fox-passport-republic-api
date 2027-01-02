import { Prisma, InvestmentType, InventoryCategory } from "@prisma/client";
import { investmentCache } from "../../utils/cache-namespaces";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import { totalPages } from "../../utils/pagination";

export function calculateDistanceKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371; // Radius of the Earth in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export default class InvestmentRepo {
  /** Retires the cached investment reads. */
  private static async retiring<T>(write: Promise<T>): Promise<T> {
    const result = await write;
    await investmentCache.invalidateAll();
    return result;
  }

  // CREATE
  static async createInvestment(data: Prisma.PartnerInvestmentCreateInput) {
    return this.retiring(
      prisma.partnerInvestment.create({
        data,
        include: {
          partner: {
            select: {
              id: true,
              name: true,
              username: true,
              imgId: true,
              roleType: true,
            },
          },
          targetVenue: {
            select: { id: true, name: true, city: true },
          },
          targetEvent: {
            select: { id: true, name: true },
          },
        },
      }),
    );
  }

  // FIND ALL (Paginated)
  static async findInvestments(params: {
    type?: InvestmentType;
    category?: InventoryCategory;
    partnerId?: string;
    status?: string;
    country?: string;
    city?: string;
    limit?: number;
    page?: number;
  }) {
    const limit = Math.min(params.limit || 20, 100);
    const page = Math.max(params.page || 1, 1);
    const skip = (page - 1) * limit;

    const where: Prisma.PartnerInvestmentWhereInput = {
      ...(params.type ? { type: params.type } : {}),
      ...(params.category ? { inventoryCategory: params.category } : {}),
      ...(params.partnerId ? { partnerId: params.partnerId } : {}),
      ...(params.status ? { status: params.status } : { status: "active" }),
      ...(params.country
        ? { country: { equals: params.country, mode: "insensitive" } }
        : {}),
      ...(params.city
        ? { city: { contains: params.city, mode: "insensitive" } }
        : {}),
    };

    const [investments, total] = await Promise.all([
      prisma.partnerInvestment.findMany({
        where,
        take: limit,
        skip,
        orderBy: { createdAt: "desc" },
        include: {
          partner: {
            select: {
              id: true,
              name: true,
              username: true,
              imgId: true,
              roleType: true,
            },
          },
          targetVenue: {
            select: { id: true, name: true, city: true },
          },
          targetEvent: {
            select: { id: true, name: true },
          },
        },
      }),
      prisma.partnerInvestment.count({ where }),
    ]);

    return {
      investments,
      total,
      totalPages: totalPages(total, limit),
    };
  }

  // FIND FOR MAP VIEW (Bounding Box or Global Country View)
  static async findInvestmentsOnMap(params: {
    type?: InvestmentType;
    category?: InventoryCategory;
    country?: string;
    bounds?: { minLat: number; maxLat: number; minLng: number; maxLng: number };
  }) {
    const where: Prisma.PartnerInvestmentWhereInput = {
      status: "active",
      lat: { not: null },
      lng: { not: null },
      ...(params.type ? { type: params.type } : {}),
      ...(params.category ? { inventoryCategory: params.category } : {}),
      ...(params.country
        ? { country: { equals: params.country, mode: "insensitive" } }
        : {}),
      ...(params.bounds
        ? {
            lat: { gte: params.bounds.minLat, lte: params.bounds.maxLat },
            lng: { gte: params.bounds.minLng, lte: params.bounds.maxLng },
          }
        : {}),
    };

    return prisma.partnerInvestment.findMany({
      where,
      take: 150,
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        type: true,
        title: true,
        description: true,
        inventoryCategory: true,
        quantityTotal: true,
        quantityAvailable: true,
        itemCondition: true,
        monetaryValue: true,
        usageTerms: true,
        dailyRentalRate: true,
        address: true,
        city: true,
        state: true,
        country: true,
        lat: true,
        lng: true,
        deliveryRadiusKm: true,
        transportPolicy: true,
        mediaUrls: true,
        status: true,
        partner: {
          select: {
            id: true,
            name: true,
            username: true,
            imgId: true,
          },
        },
      },
    });
  }

  // FIND NEARBY INVENTORY (For a specific venue or event lat/lng)
  static async findNearbyInventory(params: {
    lat: number;
    lng: number;
    category?: InventoryCategory;
    maxRadiusKm?: number;
  }) {
    const maxRadius = params.maxRadiusKm || 50;

    // Fetch active physical inventory items with coordinates
    const items = await prisma.partnerInvestment.findMany({
      where: {
        type: "physical_inventory",
        status: "active",
        lat: { not: null },
        lng: { not: null },
        ...(params.category ? { inventoryCategory: params.category } : {}),
      },
      include: {
        partner: {
          select: {
            id: true,
            name: true,
            username: true,
            imgId: true,
          },
        },
      },
    });

    // Filter and score by Haversine distance
    const nearby = items
      .map((item) => {
        const distanceKm = calculateDistanceKm(
          params.lat,
          params.lng,
          item.lat!,
          item.lng!,
        );
        const withinDelivery =
          distanceKm <=
          (item.deliveryRadiusKm != null ? item.deliveryRadiusKm : maxRadius);
        return {
          ...item,
          distanceKm: Math.round(distanceKm * 10) / 10,
          withinDeliveryRadius: withinDelivery,
        };
      })
      .filter((item) => item.withinDeliveryRadius)
      .sort((a, b) => a.distanceKm - b.distanceKm);

    return nearby;
  }

  // FIND ONE BY ID
  static async findById(id: string) {
    return prisma.partnerInvestment.findUnique({
      where: { id },
      include: {
        partner: {
          select: {
            id: true,
            name: true,
            username: true,
            imgId: true,
            city: true,
            country: true,
            roleType: true,
          },
        },
        targetVenue: {
          select: { id: true, name: true, city: true, address: true },
        },
        targetEvent: {
          select: { id: true, name: true, startAt: true },
        },
      },
    });
  }

  // UPDATE
  static async updateInvestment(
    id: string,
    data: Prisma.PartnerInvestmentUpdateInput,
  ) {
    return this.retiring(
      prisma.partnerInvestment.update({
        where: { id },
        data,
      }),
    );
  }

  /**
   * Who may consent for a target: the Venue's Mayor or the Event's Owner
   * (`Event.organizerId`). Null when the target doesn't exist.
   */
  static async findTargetOwnerId(target: {
    targetVenueId?: string | null;
    targetEventId?: string | null;
  }): Promise<string | null> {
    if (target.targetVenueId) {
      const venue = await prisma.venue.findUnique({
        where: { id: target.targetVenueId },
        select: { mayorId: true },
      });
      return venue?.mayorId ?? null;
    }
    if (target.targetEventId) {
      const event = await prisma.event.findUnique({
        where: { id: target.targetEventId },
        select: { organizerId: true },
      });
      return event?.organizerId ?? null;
    }
    return null;
  }

  /** Live investments aimed at Venues the owner is Mayor of or Events they own. */
  static async findIncomingForOwner(ownerId: string) {
    return prisma.partnerInvestment.findMany({
      where: {
        status: "active",
        OR: [
          { targetVenue: { mayorId: ownerId } },
          { targetEvent: { organizerId: ownerId } },
        ],
      },
      include: {
        partner: {
          select: { id: true, name: true, username: true, imgId: true },
        },
        targetVenue: { select: { id: true, name: true, city: true } },
        targetEvent: { select: { id: true, name: true, startAt: true } },
      },
      orderBy: [
        { ownerAcceptedAt: { sort: "asc", nulls: "first" } },
        { createdAt: "desc" },
      ],
      take: 100,
    });
  }

  /**
   * Accepts only if still active and not yet accepted, in one statement, so two
   * clicks can't both win. Returns how many rows changed (0 or 1).
   */
  static async acceptIfPending(id: string, ownerId: string, at: Date) {
    const { count } = await this.retiring(
      prisma.partnerInvestment.updateMany({
        where: { id, status: "active", ownerAcceptedAt: null },
        data: { ownerAcceptedAt: at, ownerAcceptedById: ownerId },
      }),
    );
    return count;
  }

  /**
   * Accepts a pending share only if the shares still in force on the same
   * Venue or Event, plus this one, stay within 100% (DEC-007). The target row
   * is locked first, so two acceptances on one target can't both read the
   * old total. A withdrawn share still counts until its `shareEndsAt`, since
   * bookings paid before then still pay it. Returns `{ accepted, inForce }`.
   */
  static async acceptWithinLimit(
    id: string,
    ownerId: string,
    at: Date,
    target: { targetVenueId: string } | { targetEventId: string },
    percent: number,
    db?: AppTransactionClient,
  ) {
    const accept = async (tx: AppTransactionClient) => {
      if ("targetVenueId" in target) {
        await tx.$executeRaw`SELECT 1 FROM "venues" WHERE "id" = ${target.targetVenueId} FOR UPDATE`;
      } else {
        await tx.$executeRaw`SELECT 1 FROM "events" WHERE "id" = ${target.targetEventId} FOR UPDATE`;
      }
      const others = await tx.partnerInvestment.aggregate({
        where: {
          ...target,
          id: { not: id },
          status: "active",
          revenueSharePercent: { gt: 0 },
          ownerAcceptedAt: { not: null },
          OR: [{ shareEndsAt: null }, { shareEndsAt: { gt: at } }],
        },
        _sum: { revenueSharePercent: true },
      });
      const inForce = others._sum.revenueSharePercent ?? 0;
      // Float column: compare in hundredths so 33.33 + 66.67 is exactly 100.
      if (Math.round((inForce + percent) * 100) > 100 * 100) {
        return { accepted: 0, inForce };
      }
      const { count } = await tx.partnerInvestment.updateMany({
        where: { id, status: "active", ownerAcceptedAt: null },
        data: { ownerAcceptedAt: at, ownerAcceptedById: ownerId },
      });
      return { accepted: count, inForce };
    };
    const result = db ? await accept(db) : await prisma.$transaction(accept);
    await investmentCache.invalidateAll();
    return result;
  }

  /** Declines only while active and not accepted. Returns rows changed. */
  static async declineIfPending(id: string) {
    const { count } = await this.retiring(
      prisma.partnerInvestment.updateMany({
        where: { id, status: "active", ownerAcceptedAt: null },
        data: { status: "declined" },
      }),
    );
    return count;
  }

  /**
   * Withdraws an accepted share (api#630) only if it is still active, accepted
   * and not withdrawn, in one statement, so two clicks can't both win.
   * Returns rows changed (0 or 1).
   */
  static async withdrawIfAccepted(
    id: string,
    ownerId: string,
    at: Date,
    shareEndsAt: Date,
  ) {
    const { count } = await this.retiring(
      prisma.partnerInvestment.updateMany({
        where: {
          id,
          status: "active",
          ownerAcceptedAt: { not: null },
          withdrawnAt: null,
        },
        data: { withdrawnAt: at, withdrawnById: ownerId, shareEndsAt },
      }),
    );
    return count;
  }

  /** Withdrawn shares whose end date has passed and whose investor wasn't told. */
  static async findEndedShareUnnotified(now: Date, take = 100) {
    return prisma.partnerInvestment.findMany({
      where: { shareEndsAt: { lte: now }, shareEndNotifiedAt: null },
      include: {
        targetVenue: { select: { name: true } },
        targetEvent: { select: { name: true } },
      },
      orderBy: { shareEndsAt: "asc" },
      take,
    });
  }

  /** Marks the end notice sent, once. Returns rows changed (0 or 1). */
  static async markShareEndNotified(id: string, at: Date) {
    const { count } = await prisma.partnerInvestment.updateMany({
      where: { id, shareEndNotifiedAt: null },
      data: { shareEndNotifiedAt: at },
    });
    return count;
  }

  // DELETE
  static async deleteInvestment(id: string) {
    return this.retiring(
      prisma.partnerInvestment.delete({
        where: { id },
      }),
    );
  }
}
