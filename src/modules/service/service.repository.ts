import { prisma } from "../../utils/prisma";
import { serviceCache } from "../../utils/cache-namespaces";
import { cityNeedle } from "../../utils/search-terms";
import { COORDINATOR_USER_SELECT } from "../../utils/partner-role-rules";
import { LISTING_VIDEO } from "../../utils/listing-images";
import {
  BillingRate,
  ServiceStatus,
  ServiceCategory,
  RoleType,
} from "@prisma/client";

export default class ServiceRepo {
  /** Retires the cached service reads. `AdminRepo` retires the same namespace on approval. */
  private static async retiring<T>(write: Promise<T>): Promise<T> {
    const result = await write;
    await serviceCache.invalidateAll();
    return result;
  }

  /** What `isEventCoordinator` reads about a listing's owner (api#608). */
  static findOwnerCoordinator(ownerId: string) {
    return prisma.user.findUnique({
      where: { id: ownerId },
      select: COORDINATOR_USER_SELECT,
    });
  }

  // READ ALL (public — available only)
  static async getAllServices(filters?: {
    ownerId?: string;
    category?: ServiceCategory;
    status?: ServiceStatus;
    city?: string;
    page?: number;
    limit?: number;
    /** Someone other than the owner is looking: bookable services only. */
    publicOnly?: boolean;
  }) {
    const page = filters?.page ?? 1;
    const limit = filters?.limit ?? 50;
    const skip = (page - 1) * limit;

    const where = {
      ...(filters?.ownerId && { ownerId: String(filters.ownerId) }),
      ...(filters?.category && { category: filters.category }),
      ...(filters?.status && { status: filters.status }),
      ...(filters?.city && {
        city: { contains: filters.city, mode: "insensitive" as const },
      }),
      ...(filters?.ownerId && !filters.publicOnly
        ? {}
        : { status: ServiceStatus.available }),
      deletedAt: null,
    };

    // `Promise.all`, not `$transaction`: a list and its count need no
    // transactional isolation, and demanding one means waiting for a free
    // connection to *start* a transaction — which is what times out under a
    // burst with "Unable to start a transaction in the given time". The count
    // can now shift by one against a concurrent insert; a 500 on a browse page
    // is the worse trade.
    const [services, total] = await Promise.all([
      prisma.service.findMany({
        where,
        include: {
          owner: { select: { id: true, name: true } },
          images: true,
          video: LISTING_VIDEO,
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.service.count({ where }),
    ]);

    return { services, total };
  }

  // Public browse for the search page — item-level pagination (not nested under owner)
  // so a page always holds exactly `limit` items instead of varying with how many
  // items each owner happens to have.
  static async findPublicServices(filters: {
    ownerCity?: string;
    maxPrice?: number;
    q?: string;
    category?: ServiceCategory;
    page?: number;
    limit: number;
  }) {
    const page = filters.page ?? 1;
    const limit = filters.limit;
    const skip = (page - 1) * limit;

    const ownerCity = cityNeedle(filters.ownerCity);
    const term = filters.q?.trim();
    const termCity = cityNeedle(term);
    const where = {
      status: ServiceStatus.available,
      deletedAt: null,
      ...(filters.category && { category: filters.category }),
      ...(filters.maxPrice !== undefined && {
        price: { lte: filters.maxPrice },
      }),
      owner: {
        // Providers own every Service row, performer categories included.
        roleType: { has: RoleType.providerFoxer },
        ...(ownerCity && {
          city: { contains: ownerCity, mode: "insensitive" as const },
        }),
      },
      // The search box: the service's name, its owner's name or city.
      ...(term && {
        OR: [
          { name: { contains: term, mode: "insensitive" as const } },
          { owner: { name: { contains: term, mode: "insensitive" as const } } },
          ...(termCity
            ? [
                {
                  owner: {
                    city: { contains: termCity, mode: "insensitive" as const },
                  },
                },
              ]
            : []),
        ],
      }),
    };

    const [services, total] = await Promise.all([
      prisma.service.findMany({
        where,
        select: {
          id: true,
          name: true,
          category: true,
          price: true,
          billingRate: true,
          // Where it is, so the Home map can pin it (api#871).
          city: true,
          lat: true,
          lng: true,
          images: { take: 1, select: { url: true } },
          owner: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.service.count({ where }),
    ]);

    return { services, total };
  }

  // READ ALL (admin — no status filter)
  static async getAllServicesAdmin(filters?: {
    ownerId?: string;
    category?: ServiceCategory;
    status?: ServiceStatus;
  }) {
    return prisma.service.findMany({
      where: {
        ...(filters?.ownerId && { ownerId: String(filters.ownerId) }),
        ...(filters?.category && { category: filters.category }),
        ...(filters?.status && { status: filters.status }),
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

  static async createService(data: {
    id?: string;
    ownerId: string;
    category: ServiceCategory;
    name: string;
    description: string;
    city: string;
    state?: string;
    country: string;
    isWillingToTravel?: boolean;
    tags: string[];
    price: number;
    currency?: string;
    billingRate: BillingRate;
    status?: ServiceStatus;
    venueId?: string;
    imgIds: string[];
    videoFileId?: string | null;
  }) {
    return this.retiring(
      prisma.service.create({
        data: {
          id: data.id,
          ownerId: String(data.ownerId),
          category: data.category,
          name: data.name,
          description: data.description,
          city: data.city,
          state: data.state,
          country: data.country,
          isWillingToTravel: data.isWillingToTravel,
          tags: data.tags,
          price: data.price,
          currency: data.currency,
          billingRate: data.billingRate,
          status: data.status,
          videoFileId: data.videoFileId ?? null,
          ...(data.imgIds &&
            data.imgIds.length > 0 && {
              images: { connect: data.imgIds.map((id) => ({ id })) },
            }),
        },
        include: {
          owner: { select: { id: true, name: true } },
          images: true,
          video: LISTING_VIDEO,
        },
      }),
    );
  }

  static async getServiceById(id: string) {
    return prisma.service.findUnique({
      where: { id: String(id) },
      include: {
        owner: { select: { id: true, name: true } },
        images: true,
        video: LISTING_VIDEO,
      },
    });
  }

  static async updateService(
    id: string,
    data: Partial<{
      category: ServiceCategory;
      name: string;
      description: string;
      city: string;
      state: string;
      country: string;
      isWillingToTravel: boolean;
      tags: string[];
      price: number;
      currency: string;
      billingRate: BillingRate;
      status: ServiceStatus;
      venueId: string;
      imgIds: string[];
      videoFileId: string | null;
    }>,
  ) {
    return this.retiring(
      prisma.service.update({
        where: { id: String(id) },
        data: {
          category: data.category ?? undefined,
          name: data.name ?? undefined,
          description: data.description ?? undefined,
          city: data.city ?? undefined,
          state: data.state ?? undefined,
          country: data.country ?? undefined,
          isWillingToTravel: data.isWillingToTravel ?? undefined,
          tags: data.tags ?? undefined,
          price: data.price ?? undefined,
          currency: data.currency ?? undefined,
          billingRate: data.billingRate ?? undefined,
          status: data.status ?? undefined,
          // Undefined leaves the video; null removes it.
          videoFileId: data.videoFileId,
          // `set`, not `connect`: a new image replaces the old one rather
          // than piling up next to it.
          ...(data.imgIds &&
            data.imgIds.length > 0 && {
              images: { set: data.imgIds.map((id) => ({ id })) },
            }),
        },
        include: {
          owner: { select: { id: true, name: true } },
          images: true,
          video: LISTING_VIDEO,
        },
      }),
    );
  }

  static async deleteService(id: string) {
    return this.retiring(
      prisma.service.update({
        where: { id: String(id) },
        data: { deletedAt: new Date() },
      }),
    );
  }
}
