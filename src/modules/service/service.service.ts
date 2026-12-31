import ServiceRepo from "./service.repository";
import { serviceCache } from "../../utils/cache-namespaces";
import { currencyForCountry } from "../../utils/currency";
import { fingerprint } from "../../utils/cache.util";
import { BillingRate, ServiceStatus, ServiceCategory } from "@prisma/client";
import { v4 as uuidv4 } from "uuid";
import {
  assertListingDescription,
  assertListingImages,
  assertListingPrice,
} from "../../utils/listing-images";
import {
  assertOwnerServiceMove,
  canSeeUnlistedService,
  ownerCreateStatus,
} from "./service-status";
import { forbidden } from "../../utils/errors";
import FileSvc from "../file/file.service";
import {
  COORDINATOR_NOT_APPROVED,
  EVENT_COORDINATOR_SPECIALTY,
  isEventCoordinator,
} from "../../utils/partner-role-rules";

/** Five minutes, matching the other two listing types. */
const SERVICE_TTL = 300;

/** Statuses that only take a listing off the market. */
const OFF_MARKET: readonly ServiceStatus[] = [
  ServiceStatus.draft,
  ServiceStatus.paused,
  ServiceStatus.archived,
];

/**
 * Offering Event coordinators as a service needs an approved Event
 * Coordinator application with a background clearance (api#608): the
 * category is operational authority, not a marketing tag, and before api#608
 * its bookings and reviews could earn the specialty itself.
 */
async function assertMayOfferCoordination(ownerId: string) {
  const owner = await ServiceRepo.findOwnerCoordinator(ownerId);
  if (!isEventCoordinator(owner)) throw forbidden(COORDINATOR_NOT_APPROVED);
}

export default class ServiceSvc {
  static async createService(data: {
    id?: string;
    ownerId: string;
    category: ServiceCategory;
    name: string;
    description?: string;
    city?: string;
    state?: string;
    country?: string;
    isWillingToTravel?: boolean;
    tags?: string[];
    price?: number;
    currency?: string;
    billingRate?: BillingRate;
    imgIds?: string[];
    videoFileId?: string | null;
    status?: ServiceStatus;
  }) {
    const normalized = {
      ...data,
      id: data.id ?? uuidv4(),
      // The columns are required; a draft may leave description/location empty
      // and the price at 0 until it is published (app#324).
      description: data.description ?? "",
      city: data.city ?? "",
      country: data.country ?? "",
      price: data.price ?? 0,
      isWillingToTravel: data.isWillingToTravel ?? false,
      tags: data.tags ?? [],
      // Charged in the listing country's currency, so that is the default
      // (api#668, audit INT-04): USD made a web-built listing unpayable.
      currency: data.currency ?? currencyForCountry(data.country),
      // Never live straight away: anything but a draft goes for review.
      status: ownerCreateStatus(data.status),
      billingRate: data.billingRate ?? BillingRate.daily,
    };

    const imgIds = data.imgIds ?? [];
    assertListingImages(normalized.status, imgIds.length);
    assertListingDescription(normalized.status, normalized.description);
    assertListingPrice(normalized.status, normalized.price);
    if (data.category === EVENT_COORDINATOR_SPECIALTY) {
      await assertMayOfferCoordination(data.ownerId);
    }

    const serviceData = {
      ...normalized,
      imgIds,
      videoFileId: await FileSvc.listingVideo(data.ownerId, data.videoFileId),
    };

    return ServiceRepo.createService(serviceData);
  }

  static async getAllServices(filters?: {
    ownerId?: string;
    category?: ServiceCategory;
    status?: ServiceStatus;
    city?: string;
    page?: number;
    limit?: number;
    publicOnly?: boolean;
  }) {
    // The perk sort and badge enrichment stay outside - they are `passport`'s.
    const { services, total } = await serviceCache.cached(
      `all:${fingerprint(filters ?? {})}`,
      SERVICE_TTL,
      () => ServiceRepo.getAllServices(filters),
    );
    const { default: PassportSvc } =
      await import("../passport/passport.service");
    const sorted = await PassportSvc.sortByFeaturedPerk(
      services,
      "service_featured",
      "ownerId",
    );
    const enriched = await PassportSvc.enrichWithOwnerBadge(
      sorted,
      "service_verified",
      "ownerId",
    );
    return { services: enriched, total };
  }

  static async browseServices(filters: {
    ownerCity?: string;
    maxPrice?: number;
    q?: string;
    category?: ServiceCategory;
    page?: number;
    limit: number;
  }) {
    return serviceCache.cached(
      `public:${fingerprint(filters)}`,
      SERVICE_TTL,
      () => ServiceRepo.findPublicServices(filters),
    );
  }

  /**
   * One service. While it isn't `available` (paused, archived, in review,
   * rejected) only its owner, or an admin reviewing it, can see it; anyone
   * else is told it doesn't exist.
   */
  static async getServiceById(
    id: string,
    viewer?: { userId: string; canReview: boolean } | null,
  ) {
    const service = await serviceCache.cached(`byId:${id}`, SERVICE_TTL, () =>
      ServiceRepo.getServiceById(id),
    );
    if (!service || service.deletedAt) throw new Error("Service not found");
    if (
      service.status !== ServiceStatus.available &&
      !canSeeUnlistedService(service, viewer)
    )
      throw new Error("Service not found");
    const { default: PassportSvc } =
      await import("../passport/passport.service");
    const [enriched] = await PassportSvc.enrichWithOwnerBadge(
      [service],
      "service_verified",
      "ownerId",
    );
    return enriched;
  }

  static async updateService(
    id: string,
    ownerId: string,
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
      imgIds?: string[];
      videoFileId?: string | null;
    }>,
  ) {
    const existing = await ServiceRepo.getServiceById(id);
    if (!existing || existing.deletedAt) {
      throw new Error("Service not found");
    }
    if (existing.ownerId !== ownerId) {
      throw new Error("Unauthorized");
    }
    // Approval is the admin's: the owner can't move a service live on their
    // own (service-status.ts).
    if (data.status) assertOwnerServiceMove(existing.status, data.status);
    // An Event coordinators listing, new or edited, needs an approved
    // Coordinator (api#608). Only taking it off the market is always allowed,
    // so an existing listing can't get stuck live.
    const onlyTakesOff =
      !!data.status &&
      OFF_MARKET.includes(data.status) &&
      Object.keys(data).every((k) => k === "status");
    if (
      (data.category ?? existing.category) === EVENT_COORDINATOR_SPECIALTY &&
      !onlyTakesOff
    ) {
      await assertMayOfferCoordination(ownerId);
    }
    // Checked when the status changes, i.e. on publish, so an older listing
    // that predates the image rule can still be edited in place.
    if (data.status && data.status !== existing.status) {
      assertListingImages(
        data.status,
        data.imgIds?.length ?? existing.images.length,
      );
      assertListingDescription(
        data.status,
        data.description ?? existing.description,
      );
      assertListingPrice(
        data.status,
        data.price !== undefined ? data.price : Number(existing.price),
      );
    } else if (data.price !== undefined) {
      assertListingPrice(data.status ?? existing.status, data.price);
    }

    const updated = await ServiceRepo.updateService(id, {
      ...data,
      videoFileId: await FileSvc.listingVideo(ownerId, data.videoFileId),
    });
    // Taking a booked service off the market is allowed; the Event Foxers it
    // is booked for are told so they can replace it.
    if (
      data.status &&
      data.status !== existing.status &&
      ["draft", "pending", "paused", "archived", "rejected"].includes(
        data.status,
      )
    ) {
      await import("../event-transaction/event-conflict.service")
        .then(({ default: ConflictSvc }) =>
          ConflictSvc.notifyListingGone("service", id),
        )
        .catch((err) =>
          console.error(`Conflict alert failed for service ${id}`, err),
        );
    }
    return updated;
  }

  static async deleteService(id: string, requesterId: string) {
    const service = await ServiceRepo.getServiceById(id);
    if (!service || service.deletedAt) {
      throw new Error("Service not found");
    }
    if (service.ownerId !== requesterId) {
      throw new Error("You are not authorized to delete this service");
    }

    await ServiceRepo.deleteService(id);
    await import("../event-transaction/event-conflict.service")
      .then(({ default: ConflictSvc }) =>
        ConflictSvc.notifyListingGone("service", id),
      )
      .catch((err) =>
        console.error(`Conflict alert failed for service ${id}`, err),
      );
    return { message: "Service deleted successfully" };
  }

  /**
   * Every service listing, for the admin console. Gated on `queue:read`.
   *
   * Pass-through. It exists so controllers reach the data layer through a
   * service, which `tools/validate-architecture.mjs` enforces.
   */
  static async getAllServicesAdmin(filters?: {
    ownerId?: string;
    category?: ServiceCategory;
    status?: ServiceStatus;
  }) {
    return serviceCache.cached(
      `admin:${fingerprint(filters ?? {})}`,
      SERVICE_TTL,
      () => ServiceRepo.getAllServicesAdmin(filters),
    );
  }
}
