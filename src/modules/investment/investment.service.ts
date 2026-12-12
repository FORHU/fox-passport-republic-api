import {
  InvestmentType,
  InventoryCategory,
  TransportPolicy,
} from "@prisma/client";
import InvestmentRepo from "./investment.repository";
import { investmentCache, INVESTMENT_TTL } from "../../utils/cache-namespaces";
import { fingerprint } from "../../utils/cache.util";
import UsersRepo from "../users/users.repository";
import { can } from "../../types/permissions";
import FeedRepo from "../feed/feed.repository";
import VenueRepo from "../venue/venue.repository";
import NotificationService from "../notifications/user-notification.service";
import {
  badRequest,
  conflict,
  forbidden,
  notFound,
  AppError,
} from "../../utils/errors";

type ConsentFields = {
  targetVenueId: string | null;
  targetEventId: string | null;
  revenueSharePercent: number | null;
  // A string when the row comes back from the JSON cache.
  ownerAcceptedAt: Date | string | null;
};

/**
 * Whether the target's owner has to accept before this investment pays out
 * (api#537): only an investment that takes a revenue share from a target.
 */
export const needsOwnerAcceptance = (inv: ConsentFields) =>
  !!(inv.targetVenueId || inv.targetEventId) &&
  (inv.revenueSharePercent ?? 0) > 0;

/** How the owner-consent step stands, for clients to show. */
export const ownerAcceptanceOf = (
  inv: ConsentFields,
): "not_needed" | "pending" | "accepted" =>
  !needsOwnerAcceptance(inv)
    ? "not_needed"
    : inv.ownerAcceptedAt
      ? "accepted"
      : "pending";

/** Notice an owner gives when withdrawing an accepted share (ADR 0014). */
export const WITHDRAWAL_NOTICE_DAYS = 30;

/** The day a share withdrawn at `at` stops: `at` plus the notice period. */
export const shareEndDate = (at: Date) =>
  new Date(at.getTime() + WITHDRAWAL_NOTICE_DAYS * 24 * 60 * 60 * 1000);

const formatEndDate = (d: Date) =>
  d.toLocaleDateString("en-PH", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "Asia/Manila",
  });

export interface CreateInvestmentDTO {
  type: InvestmentType;
  title: string;
  description: string;
  inventoryCategory?: InventoryCategory;
  quantityTotal?: number;
  itemCondition?: string;
  monetaryValue?: number;
  usageTerms?: string;
  dailyRentalRate?: number;
  revenueSharePercent?: number;
  address?: string;
  city?: string;
  state?: string;
  country?: string;
  lat?: number;
  lng?: number;
  deliveryRadiusKm?: number;
  transportPolicy?: TransportPolicy;
  targetVenueId?: string;
  targetEventId?: string;
  mediaUrls?: string[];
  broadcastToFeed?: boolean;
}

/** Hub-descriptive fields only — money and ownership fields stay fixed. */
export type UpdateInvestmentDTO = Partial<
  Pick<
    CreateInvestmentDTO,
    | "title"
    | "description"
    | "inventoryCategory"
    | "quantityTotal"
    | "itemCondition"
    | "usageTerms"
    | "address"
    | "city"
    | "state"
    | "country"
    | "lat"
    | "lng"
    | "deliveryRadiusKm"
    | "transportPolicy"
    | "mediaUrls"
  >
>;

/**
 * An accepted revenue share that still pays: not withdrawn, or withdrawn but
 * not yet past its notice (ADR 0014). Ending one takes 30 days' notice from
 * either side, never an instant cancel, archive or delete.
 */
const shareInForce = (
  inv: {
    revenueSharePercent: number | null;
    ownerAcceptedAt: Date | null;
    shareEndsAt: Date | null;
  },
  now = new Date(),
) =>
  (inv.revenueSharePercent ?? 0) > 0 &&
  inv.ownerAcceptedAt !== null &&
  (inv.shareEndsAt === null || inv.shareEndsAt > now);

export default class InvestmentSvc {
  // CREATE INVESTMENT
  static async createInvestment(partnerId: string, data: CreateInvestmentDTO) {
    const user = await UsersRepo.findUserById(partnerId);
    if (!user) throw new Error("Partner not found");

    const isPartner =
      user.roleType?.includes("investor") || can(user, "investments:manage");
    if (!isPartner) {
      throw new Error(
        "Only Partner Foxers (investors) can register capital or inventory investments.",
      );
    }

    const { broadcastToFeed, targetVenueId, targetEventId, ...investmentData } =
      data;

    const takesShare = (investmentData.revenueSharePercent ?? 0) > 0;
    if (takesShare && targetVenueId && targetEventId) {
      throw badRequest(
        "A revenue share can come from one Venue or one Event, not both.",
      );
    }
    const venueOwnerId = targetVenueId
      ? await InvestmentRepo.findTargetOwnerId({ targetVenueId })
      : null;
    if (targetVenueId && !venueOwnerId) throw notFound("Target Venue");
    const eventOwnerId = targetEventId
      ? await InvestmentRepo.findTargetOwnerId({ targetEventId })
      : null;
    if (targetEventId && !eventOwnerId) throw notFound("Target Event");

    const investment = await InvestmentRepo.createInvestment({
      ...investmentData,
      monetaryValue: investmentData.monetaryValue ?? 0,
      quantityAvailable: investmentData.quantityTotal ?? 1,
      partner: { connect: { id: partnerId } },
      ...(targetVenueId
        ? { targetVenue: { connect: { id: targetVenueId } } }
        : {}),
      ...(targetEventId
        ? { targetEvent: { connect: { id: targetEventId } } }
        : {}),
    });

    // Optionally broadcast announcement card to the Republic Foxer Partners Feed
    if (broadcastToFeed) {
      try {
        const itemInfo =
          investment.type === "physical_inventory"
            ? `📦 [Inventory Hub] ${investment.quantityTotal}x ${investment.title} deployed at ${investment.city ?? "Depot"}, ${investment.country ?? "Republic"}. Terms: ${investment.usageTerms || "Available for partner venues"}.`
            : `💼 [Partner Capital] ${investment.title}: ₱${Number(investment.monetaryValue).toLocaleString()} allocated for venue / event growth.`;

        await FeedRepo.createPost({
          authorId: partnerId,
          type: "partner_announcement",
          tab: "partners",
          content: `${itemInfo}\n\n${investment.description}`,
          mediaUrls: investment.mediaUrls ?? [],
          venueId: investment.targetVenueId ?? null,
        });
      } catch (err) {
        console.error("Failed to auto-broadcast investment to feed:", err);
      }
    }

    // The share pays nothing until the owner accepts, so tell them it's waiting.
    const ownerId = venueOwnerId ?? eventOwnerId;
    if (takesShare && ownerId && ownerId !== partnerId) {
      const where =
        investment.targetVenue?.name ?? investment.targetEvent?.name ?? "";
      await NotificationService.create({
        userId: ownerId,
        type: "investment_pending_acceptance",
        title: "An investment is waiting for you",
        message: `${investment.partner.name} wants to invest in ${where} for a ${investment.revenueSharePercent}% revenue share. Nothing is taken from your payouts unless you accept.`,
        metadata: {
          investmentId: investment.id,
          // Opens the Partnerships tab where the owner decides (web).
          link: "/creator-dashboard/partnerships?tab=investments",
        },
      });
    }

    return { ...investment, ownerAcceptance: ownerAcceptanceOf(investment) };
  }

  // GET /v1/investments/incoming: aimed at what the caller owns, pending first.
  static async listIncoming(ownerId: string) {
    const rows = await InvestmentRepo.findIncomingForOwner(ownerId);
    return rows.map((r) => ({ ...r, ownerAcceptance: ownerAcceptanceOf(r) }));
  }

  /**
   * The checks shared by accept and decline: the investment is live, the
   * caller owns its target, and the caller isn't the investor.
   */
  private static async findForOwnerDecision(id: string, callerId: string) {
    const investment = await InvestmentRepo.findById(id);
    if (!investment || investment.status === "deleted") {
      throw notFound("Investment");
    }
    const ownerId = await InvestmentRepo.findTargetOwnerId(investment);
    if (!ownerId || ownerId !== callerId) {
      throw forbidden(
        "Only the target Venue's Mayor or Event's Owner can decide on this investment.",
      );
    }
    if (investment.partnerId === callerId) {
      throw badRequest("You can't decide on your own investment.");
    }
    if (investment.status !== "active") {
      throw badRequest(`This investment is ${investment.status}.`);
    }
    if (investment.ownerAcceptedAt) {
      throw conflict("This investment is already accepted.");
    }
    return investment;
  }

  // PATCH /v1/investments/:id/accept
  static async acceptInvestment(id: string, callerId: string) {
    const investment = await this.findForOwnerDecision(id, callerId);
    if (!needsOwnerAcceptance(investment)) {
      throw badRequest("This investment has no revenue share to accept.");
    }
    // Legacy rows may name both targets; one owner can't consent for the other.
    if (investment.targetVenueId && investment.targetEventId) {
      throw badRequest(
        "This investment targets both a Venue and an Event. The investor has to cancel it and send one per target.",
      );
    }
    const target = investment.targetVenueId
      ? { targetVenueId: investment.targetVenueId }
      : { targetEventId: investment.targetEventId! };
    const percent = investment.revenueSharePercent ?? 0;
    const { accepted, inForce } = await InvestmentRepo.acceptWithinLimit(
      id,
      callerId,
      new Date(),
      target,
      percent,
    );
    if (!accepted && Math.round((inForce + percent) * 100) > 100 * 100) {
      // DEC-007: every accepted share must be payable in full.
      throw new AppError(
        `Accepting this ${percent}% share would bring the revenue shares on this ${investment.targetVenueId ? "venue" : "event"} to ${+(inForce + percent).toFixed(2)}%. Shares already in force total ${+inForce.toFixed(2)}%, so at most ${+Math.max(0, 100 - inForce).toFixed(2)}% can be accepted.`,
        409,
        "REVENUE_SHARE_LIMIT",
      );
    }
    if (!accepted) throw conflict("This investment changed. Reload it.");

    const where =
      investment.targetVenue?.name ?? investment.targetEvent?.name ?? "";
    await NotificationService.create({
      userId: investment.partnerId,
      type: "investment_accepted",
      title: "Investment accepted",
      message: `${where} accepted "${investment.title}". Your ${investment.revenueSharePercent}% revenue share starts with the next paid booking.`,
      metadata: {
        investmentId: id,
        // The investor's own investments (web).
        link: "/republic/investments",
      },
    });
    return this.getInvestmentById(id);
  }

  // PATCH /v1/investments/:id/decline
  static async declineInvestment(id: string, callerId: string) {
    const investment = await this.findForOwnerDecision(id, callerId);
    const changed = await InvestmentRepo.declineIfPending(id);
    if (!changed) throw conflict("This investment changed. Reload it.");

    const where =
      investment.targetVenue?.name ?? investment.targetEvent?.name ?? "";
    await NotificationService.create({
      userId: investment.partnerId,
      type: "investment_declined",
      title: "Investment declined",
      message: `${where} declined "${investment.title}".`,
      metadata: {
        investmentId: id,
        // The investor's own investments (web).
        link: "/republic/investments",
      },
    });
    return this.getInvestmentById(id);
  }

  /**
   * PATCH /v1/investments/:id/withdraw (api#630, ADR 0014): the target's owner
   * ends an accepted revenue share with 30 days' notice. It can't be
   * cancelled. Payouts read `shareEndsAt` (PayoutSvc.resolveInvestorSplit):
   * a booking paid before it still pays the share, and nothing already paid
   * changes.
   */
  static async withdrawInvestment(id: string, callerId: string) {
    const investment = await InvestmentRepo.findById(id);
    if (!investment || investment.status === "deleted") {
      throw notFound("Investment");
    }
    const ownerId = await InvestmentRepo.findTargetOwnerId(investment);
    if (!ownerId || ownerId !== callerId) {
      throw forbidden(
        "Only the target Venue's Mayor or Event's Owner can withdraw this revenue share.",
      );
    }
    if (investment.partnerId === callerId) {
      throw badRequest("You can't withdraw your own investment.");
    }
    if (investment.status !== "active") {
      throw badRequest(`This investment is ${investment.status}.`);
    }
    if (!needsOwnerAcceptance(investment)) {
      throw badRequest("This investment has no revenue share to withdraw.");
    }
    if (!investment.ownerAcceptedAt) {
      throw badRequest(
        "Only an accepted revenue share can be withdrawn. Decline it instead.",
      );
    }
    if (investment.withdrawnAt) {
      throw conflict("This revenue share is already withdrawn.");
    }

    const at = new Date();
    const endsAt = shareEndDate(at);
    const changed = await InvestmentRepo.withdrawIfAccepted(
      id,
      callerId,
      at,
      endsAt,
    );
    if (!changed) throw conflict("This investment changed. Reload it.");

    const where =
      investment.targetVenue?.name ?? investment.targetEvent?.name ?? "";
    await NotificationService.create({
      userId: investment.partnerId,
      type: "investment_share_withdrawn",
      title: "Revenue share withdrawn",
      message: `${where} withdrew your ${investment.revenueSharePercent}% revenue share in "${investment.title}". It ends on ${formatEndDate(endsAt)}: bookings paid before then still pay your share.`,
      metadata: {
        investmentId: id,
        shareEndsAt: endsAt.toISOString(),
        link: "/republic/investments",
      },
    });
    return this.getInvestmentById(id);
  }

  /**
   * Hourly (jobs/investment-share-end.job.ts): tells each investor whose
   * withdrawn share has reached its end date. Marked first, so a share is
   * announced once even if two runs overlap. Returns how many were told.
   */
  static async notifyEndedShares(now = new Date()) {
    const ended = await InvestmentRepo.findEndedShareUnnotified(now);
    let told = 0;
    for (const inv of ended) {
      if (!(await InvestmentRepo.markShareEndNotified(inv.id, now))) continue;
      const where = inv.targetVenue?.name ?? inv.targetEvent?.name ?? "";
      await NotificationService.create({
        userId: inv.partnerId,
        type: "investment_share_ended",
        title: "Revenue share ended",
        message: `Your ${inv.revenueSharePercent}% revenue share in "${inv.title}" at ${where} has ended. Bookings paid from now on no longer pay it.`,
        metadata: { investmentId: inv.id, link: "/republic/investments" },
      });
      told++;
    }
    return told;
  }

  // GET LIST (Paginated)
  static async getInvestments(params: {
    type?: InvestmentType;
    category?: InventoryCategory;
    partnerId?: string;
    status?: string;
    country?: string;
    city?: string;
    limit?: number;
    page?: number;
  }) {
    return investmentCache.cached(
      `list:${fingerprint(params)}`,
      INVESTMENT_TTL,
      () => InvestmentRepo.findInvestments(params),
    );
  }

  // GET MAP VIEW PINS
  static async getInvestmentsOnMap(params: {
    type?: InvestmentType;
    category?: InventoryCategory;
    country?: string;
    bounds?: { minLat: number; maxLat: number; minLng: number; maxLng: number };
  }) {
    return investmentCache.cached(
      `map:${fingerprint(params)}`,
      INVESTMENT_TTL,
      () => InvestmentRepo.findInvestmentsOnMap(params),
    );
  }

  // GET NEARBY INVENTORY FOR A VENUE (Equipment Pooling)
  static async getNearbyInventoryForVenue(params: {
    venueId: string;
    category?: InventoryCategory;
    maxRadiusKm?: number;
  }) {
    const venue = await VenueRepo.findVenueById(params.venueId);
    if (!venue) throw new Error("Venue not found");

    if (venue.lat == null || venue.lng == null) {
      return [];
    }

    // Keyed on the venue's coordinates rather than its id: two venues at the
    // same point have the same neighbours, and the venue lookup above already
    // ran against `venueCache`.
    return investmentCache.cached(
      `nearby:${fingerprint({ lat: venue.lat, lng: venue.lng, category: params.category, maxRadiusKm: params.maxRadiusKm })}`,
      INVESTMENT_TTL,
      () =>
        InvestmentRepo.findNearbyInventory({
          lat: venue.lat as number,
          lng: venue.lng as number,
          category: params.category,
          maxRadiusKm: params.maxRadiusKm,
        }),
    );
  }

  // GET SINGLE
  static async getInvestmentById(id: string) {
    const investment = await investmentCache.cached(
      `byId:${id}`,
      INVESTMENT_TTL,
      () => InvestmentRepo.findById(id),
    );
    if (!investment || investment.status === "deleted") {
      throw notFound("Investment");
    }
    return { ...investment, ownerAcceptance: ownerAcceptanceOf(investment) };
  }

  /**
   * The investment, if the requester owns it or holds `investments:manage`.
   * Soft-deleted rows are treated as gone.
   */
  private static async findManageable(id: string, requesterId: string) {
    const investment = await InvestmentRepo.findById(id);
    if (!investment || investment.status === "deleted") {
      throw notFound("Investment");
    }

    if (investment.partnerId !== requesterId) {
      const requester = await UsersRepo.findUserById(requesterId);
      if (!requester || !can(requester, "investments:manage")) {
        throw forbidden("You can only manage your own investments");
      }
    }
    return investment;
  }

  /**
   * Takes an active investment out of circulation. `resolveInvestorSplit`
   * only ever matches `status: "active"` investments, and every list/map
   * query defaults to active, so flipping the status is the whole mechanism:
   * the next payout on that venue/event simply stops seeing it.
   */
  private static async retire(
    id: string,
    requesterId: string,
    status: "cancelled" | "archived",
  ) {
    const investment = await this.findManageable(id, requesterId);
    if (investment.status !== "active") {
      throw badRequest(
        `Cannot ${status === "cancelled" ? "cancel" : "archive"} an investment that is ${investment.status}`,
      );
    }
    if (shareInForce(investment)) {
      throw conflict(
        "This revenue share was accepted. Withdraw it instead: it ends 30 days after the notice.",
      );
    }
    return InvestmentRepo.updateInvestment(id, { status });
  }

  /**
   * An investor's exit from a revenue-share/inventory pledge. One the owner
   * hasn't accepted ends at once. An accepted share takes the same 30 days'
   * notice an owner's withdrawal does (owner decision, 2026-12-12): bookings
   * paid before the end still pay it, and nothing already paid changes.
   */
  static async cancelInvestment(id: string, requesterId: string) {
    const investment = await this.findManageable(id, requesterId);
    if (!shareInForce(investment)) {
      return this.retire(id, requesterId, "cancelled");
    }
    if (investment.withdrawnAt) {
      throw conflict("This revenue share is already withdrawn.");
    }
    const at = new Date();
    const endsAt = shareEndDate(at);
    const changed = await InvestmentRepo.withdrawIfAccepted(
      id,
      requesterId,
      at,
      endsAt,
    );
    if (!changed) throw conflict("This investment changed. Reload it.");

    const ownerId = await InvestmentRepo.findTargetOwnerId(investment);
    if (ownerId) {
      await NotificationService.create({
        userId: ownerId,
        type: "investment_share_withdrawn_by_investor",
        title: "Investor withdrew a revenue share",
        message: `${investment.partner?.name ?? "The investor"} withdrew their ${investment.revenueSharePercent}% revenue share in "${investment.title}". It ends on ${formatEndDate(endsAt)}: bookings paid before then still pay it.`,
        metadata: { investmentId: id, shareEndsAt: endsAt.toISOString() },
      });
    }
    return this.getInvestmentById(id);
  }

  static async archiveInvestment(id: string, requesterId: string) {
    return this.retire(id, requesterId, "archived");
  }

  static async updateInvestment(
    id: string,
    requesterId: string,
    data: UpdateInvestmentDTO,
  ) {
    await this.findManageable(id, requesterId);
    return InvestmentRepo.updateInvestment(id, {
      ...data,
      // ponytail: nothing allocates units yet, so available always equals
      // total; shift by the delta instead once allocations decrement it.
      ...(data.quantityTotal != null
        ? { quantityAvailable: data.quantityTotal }
        : {}),
    });
  }

  /** Soft delete: the row is kept so payout history still resolves. */
  static async deleteInvestment(id: string, requesterId: string) {
    const investment = await this.findManageable(id, requesterId);
    if (shareInForce(investment)) {
      throw conflict(
        "This revenue share was accepted. Withdraw it instead: it ends 30 days after the notice.",
      );
    }
    return InvestmentRepo.updateInvestment(id, { status: "deleted" });
  }
}
