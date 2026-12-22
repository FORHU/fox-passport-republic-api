import {
  AppError,
  sendAppError,
  fromPrisma,
  sendServerError,
  sendClientError,
} from "../../utils/errors";
import { Request, Response } from "express";
import Joi from "joi";
import VenueSvc from "./venue.service";
import { can } from "../../types/permissions";
import { withoutRejectionReason } from "../../utils/rejection-reason";
import CancellationPolicySvc from "../cancellation-policy/cancellation-policy.service";
import {
  VenueStatus,
  VenueCategory,
  VenueCoverage,
  BillingRate,
  Prisma,
} from "@prisma/client";
import {
  MIN_POLYGON_VERTICES,
  MAX_POLYGON_VERTICES,
  LngLat,
} from "../../utils/geo";
import { weeklyHoursProblem } from "../availability/blocked-days";
import { announceAdminQueueChanged } from "../../infrastructure/socket/invalidate";
import {
  LONG_DESCRIPTION_MAX,
  descriptionJoi,
  nameJoi,
  priceJoi,
  quantityJoi,
} from "../../utils/limits";

// Only `name` is guaranteed: a draft may leave the rest out (api#365).
interface CreateVenuePayload {
  name: string;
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
  cancellationType?: string;
  flexibleRefundPercent?: number;
  flexibleRefundHours?: number;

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
}

type StudioItem = { id?: unknown; name?: unknown; value?: unknown };

const itemName = (item: StudioItem) =>
  typeof item.name === "string" ? item.name.trim() : "";

const sameItem = (a: StudioItem, b: StudioItem) =>
  (a.id != null && a.id === b.id) ||
  (itemName(a) !== "" &&
    itemName(a).toLowerCase() === itemName(b).toLowerCase());

/**
 * api#496: `operatingHours` stays free-form JSON, but its venue builder items
 * (`studioResources`) follow two rules on create and update: an Included item
 * has no price, and an item is either Included or an add-on, never both.
 */
const operatingHoursJoi = () =>
  Joi.any().custom((value, helpers) => {
    const weeklyProblem = weeklyHoursProblem(value?.weekly);
    if (weeklyProblem) {
      return helpers.message({ custom: weeklyProblem }, {});
    }
    const resources = value?.studioResources;
    if (!resources || typeof resources !== "object") return value;
    const included: StudioItem[] = Array.isArray(resources.includedItems)
      ? resources.includedItems
      : [];
    const addons: StudioItem[] = Array.isArray(resources.addonItems)
      ? resources.addonItems
      : [];
    const priced = included.find(
      (i) => i && i.value != null && Number(i.value) !== 0,
    );
    if (priced) {
      return helpers.message(
        {
          custom:
            "Included item {#name} can't have a price. Set it to 0, or move it to the add-ons to charge for it.",
        },
        { name: itemName(priced) || "(unnamed)" },
      );
    }
    const both = included.find(
      (i) => i && addons.some((a) => a && sameItem(i, a)),
    );
    if (both) {
      return helpers.message(
        {
          custom:
            "{#name} is both Included and an add-on. Keep it in one of them.",
        },
        { name: itemName(both) || "(unnamed)" },
      );
    }
    return value;
  });

export default class VenueCtrl {
  // Create Venue Controller
  static async createVenue(req: Request, res: Response) {
    // A draft needs only a name (api#365): Venue Studio's Save Draft sends
    // what is filled so far. Everything else is required to publish, here and
    // again in VenueSvc when a draft is published later.
    const publishOnly = <T extends Joi.Schema>(rule: T) =>
      rule.when("status", {
        is: VenueStatus.draft,
        then: Joi.optional(),
        otherwise: Joi.required(),
      });
    const schema = Joi.object<CreateVenuePayload>({
      name: nameJoi().required(),
      description: publishOnly(descriptionJoi(LONG_DESCRIPTION_MAX)),
      category: publishOnly(
        Joi.string()
          .valid(...Object.values(VenueCategory))
          .messages({
            "any.only": "Please select a valid venue category.",
            "any.required": "Venue category is required to publish.",
          }),
      ),
      capacity: publishOnly(quantityJoi()),
      address: publishOnly(Joi.string()),
      city: publishOnly(Joi.string()),
      state: Joi.string().optional(),
      district: Joi.string().allow("").optional(),
      country: publishOnly(Joi.string()),
      lat: Joi.number().min(-90).max(90).optional(),
      lng: Joi.number().min(-180).max(180).optional(),
      // Optional for both draft and publish - shape drawing is no longer required (api#438)
      boundary: Joi.array()
        .items(
          Joi.array()
            .length(2)
            .items(
              Joi.number().min(-180).max(180),
              Joi.number().min(-90).max(90),
            ),
        )
        .min(MIN_POLYGON_VERTICES)
        .max(MAX_POLYGON_VERTICES)
        .optional(),
      imgIds: Joi.array()
        .items(Joi.string())
        .max(5)
        .when("status", {
          is: VenueStatus.draft,
          then: Joi.optional(),
          otherwise: Joi.array().min(1).required(),
        }),
      // One optional video beside the photos; null removes it.
      videoFileId: Joi.string().uuid().allow(null).optional(),
      spaceType: Joi.array().items(Joi.string()).optional(),
      amenities: Joi.array().items(Joi.string()).optional(),
      techAv: Joi.array().items(Joi.string()).optional(),
      staffing: Joi.array().items(Joi.string()).optional(),
      policies: Joi.array().items(Joi.string()).optional(),
      status: Joi.string()
        .valid(...Object.values(VenueStatus))
        .optional(),
      price: priceJoi().optional(),
      extraGuestRate: priceJoi().optional(),
      billingRate: Joi.string()
        .valid("hourly", "daily", "weekly", "monthly", "yearly", "one_time")
        .default("daily"),
      cancellationPolicyId: Joi.string().uuid().optional(),
      cancellationType: Joi.string()
        .valid("Flexible", "Non-Refundable")
        .optional(),
      flexibleRefundPercent: Joi.number().integer().min(0).max(100).optional(),
      flexibleRefundHours: Joi.number().integer().min(0).optional(),

      facilities: Joi.array().items(Joi.string()).optional(),
      recommendedCapacity: quantityJoi().optional(),
      seatingArrangements: Joi.array().items(Joi.string()).optional(),
      stageConfig: Joi.string().optional(),
      setupOptions: Joi.array().items(Joi.string()).optional(),
      operatingHours: operatingHoursJoi().optional(),
      // mobile#498: one of six areas; null clears it on an update.
      coverageArea: Joi.string()
        .valid(...Object.values(VenueCoverage))
        .allow(null)
        .optional()
        .messages({
          "any.only": `Coverage area must be one of: ${Object.values(VenueCoverage).join(", ")}.`,
        }),
      blockedDates: Joi.array().items(Joi.date().iso()).optional(),
      minBookingTime: quantityJoi().optional(),
      depositRequirements: Joi.string().optional(),
      floorPlanUrls: Joi.array().items(Joi.string()).optional(),
      seatingLayoutUrls: Joi.array().items(Joi.string()).optional(),
      parkingInformation: Joi.string().optional(),
      accessibilityInformation: Joi.string().optional(),
      entranceInstructions: Joi.string().optional(),
      recommendedAssets: Joi.array().items(Joi.string().uuid()).optional(),
      recommendedServices: Joi.array().items(Joi.string().uuid()).optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) {
      return sendClientError(res, error, 400);
    }

    try {
      // mayorId comes from the authenticated user's JWT token
      const mayorId = req.user?.userId;
      if (!mayorId) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      let cancellationPolicyId = value.cancellationPolicyId;
      if (
        value.cancellationPolicyId ||
        (value as any).cancellationType ||
        value.status !== VenueStatus.draft
      ) {
        cancellationPolicyId = await CancellationPolicySvc.resolvePolicy({
          cancellationPolicyId: value.cancellationPolicyId,
          cancellationType: (value as any).cancellationType,
          flexibleRefundPercent: (value as any).flexibleRefundPercent,
          flexibleRefundHours: (value as any).flexibleRefundHours,
        }).catch(() => value.cancellationPolicyId);
      }

      const {
        cancellationType: _cType,
        flexibleRefundPercent: _frp,
        flexibleRefundHours: _frh,
        ...validVenueData
      } = value as any;

      const venueData = {
        ...validVenueData,
        ...(cancellationPolicyId && { cancellationPolicyId }),
        mayorId,
      };
      const venue = await VenueSvc.createVenue(venueData);
      announceAdminQueueChanged();
      return res
        .status(201)
        .json({ message: "Venue created successfully", venue });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const safe = fromPrisma(e);
      if (safe) return sendAppError(res, safe);
      const error = e as Error;
      const status = error.message?.includes("overlaps an existing venue")
        ? 409
        : 400;
      return res
        .status(status)
        .json({ message: error.message || "Failed to create venue" });
    }
  }

  // READ Venues Controller with optional query parameters for filtering
  // `hostId` accepted as a deprecated alias for `mayorId` (see venue.repository.ts)
  static async getVenues(req: Request, res: Response) {
    try {
      const {
        mayorId: _mayorId,
        hostId,
        page,
        limit,
        north,
        south,
        east,
        west,
        category,
        lightweight,
        search,
      } = req.query;
      const mayorId = (_mayorId ?? hostId) as string | undefined;

      const parsedNorth =
        north != null && north !== "" ? Number(north) : undefined;
      const parsedSouth =
        south != null && south !== "" ? Number(south) : undefined;
      const parsedEast = east != null && east !== "" ? Number(east) : undefined;
      const parsedWest = west != null && west !== "" ? Number(west) : undefined;
      const isLightweight = lightweight === "true";

      const { venues, total } = await VenueSvc.getVenues({
        ...(mayorId && { mayorId }),
        page: page ? Number(page) : undefined,
        limit: limit
          ? Math.min(Number(limit), isLightweight ? 1000 : 100)
          : isLightweight
            ? 1000
            : undefined,
        ...(parsedNorth != null &&
          !isNaN(parsedNorth) && { north: parsedNorth }),
        ...(parsedSouth != null &&
          !isNaN(parsedSouth) && { south: parsedSouth }),
        ...(parsedEast != null && !isNaN(parsedEast) && { east: parsedEast }),
        ...(parsedWest != null && !isNaN(parsedWest) && { west: parsedWest }),
        ...(category && { category: category as VenueCategory }),
        ...(search && typeof search === "string" && { search }),
        lightweight: isLightweight,
      });
      // The Mayor and the admins see why a venue was rejected (D6).
      const ownerView =
        !!mayorId &&
        (req.user?.userId === mayorId ||
          (!!req.user && can(req.user, "queue:read")));
      return res.status(200).json({
        venues: ownerView ? venues : withoutRejectionReason(venues),
        total,
      });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  // READ Venue by ID Controller
  static async getVenueById(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const requesterId = req.user?.userId as string | undefined;
      const venue = await VenueSvc.getVenueById(id, requesterId);
      return res.status(200).json({ venue });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendClientError(res, error, 404);
    }
  }

  static async updateVenue(req: Request, res: Response) {
    const schema = Joi.object({
      name: nameJoi().optional(),
      description: descriptionJoi(LONG_DESCRIPTION_MAX).optional(),
      category: Joi.string()
        .valid(...Object.values(VenueCategory))
        .messages({
          "any.only": "Please select a valid venue category.",
        })
        .optional(),
      capacity: quantityJoi().optional(),
      price: priceJoi().optional(),
      extraGuestRate: priceJoi().optional(),

      address: Joi.string().optional(),
      city: Joi.string().optional(),
      state: Joi.string().optional(),
      district: Joi.string().allow("").optional(),
      country: Joi.string().optional(),
      lat: Joi.number().min(-90).max(90).optional(),
      lng: Joi.number().min(-180).max(180).optional(),
      boundary: Joi.array()
        .items(
          Joi.array()
            .length(2)
            .items(
              Joi.number().min(-180).max(180),
              Joi.number().min(-90).max(90),
            ),
        )
        .min(MIN_POLYGON_VERTICES)
        .max(MAX_POLYGON_VERTICES)
        .optional(),
      imgIds: Joi.array().items(Joi.string()).max(5).optional(),
      // One optional video beside the photos; null removes it.
      videoFileId: Joi.string().uuid().allow(null).optional(),
      spaceType: Joi.array().items(Joi.string()).optional(),
      amenities: Joi.array().items(Joi.string()).optional(),
      techAv: Joi.array().items(Joi.string()).optional(),
      staffing: Joi.array().items(Joi.string()).optional(),
      policies: Joi.array().items(Joi.string()).optional(),
      status: Joi.string()
        .valid(...Object.values(VenueStatus))
        .optional(),
      billingRate: Joi.string()
        .valid("hourly", "daily", "weekly", "monthly", "yearly", "one_time")
        .optional(),
      cancellationPolicyId: Joi.string().uuid().optional(),
      cancellationType: Joi.string()
        .valid("Flexible", "Non-Refundable")
        .optional(),
      flexibleRefundPercent: Joi.number().integer().min(0).max(100).optional(),
      flexibleRefundHours: Joi.number().integer().min(0).optional(),

      facilities: Joi.array().items(Joi.string()).optional(),
      recommendedCapacity: quantityJoi().optional(),
      seatingArrangements: Joi.array().items(Joi.string()).optional(),
      stageConfig: Joi.string().optional(),
      setupOptions: Joi.array().items(Joi.string()).optional(),
      operatingHours: operatingHoursJoi().optional(),
      // mobile#498: one of six areas; null clears it on an update.
      coverageArea: Joi.string()
        .valid(...Object.values(VenueCoverage))
        .allow(null)
        .optional()
        .messages({
          "any.only": `Coverage area must be one of: ${Object.values(VenueCoverage).join(", ")}.`,
        }),
      blockedDates: Joi.array().items(Joi.date().iso()).optional(),
      minBookingTime: quantityJoi().optional(),
      depositRequirements: Joi.string().optional(),
      floorPlanUrls: Joi.array().items(Joi.string()).optional(),
      seatingLayoutUrls: Joi.array().items(Joi.string()).optional(),
      parkingInformation: Joi.string().optional(),
      accessibilityInformation: Joi.string().optional(),
      entranceInstructions: Joi.string().optional(),
      recommendedAssets: Joi.array().items(Joi.string().uuid()).optional(),
      recommendedServices: Joi.array().items(Joi.string().uuid()).optional(),
    }).min(1);

    const { error, value } = schema.validate(req.body);
    if (error) {
      return sendClientError(res, error, 400);
    }

    try {
      const requesterId = req.user?.userId;
      const requesterRole = req.user?.systemRole;
      if (!requesterId)
        return res.status(401).json({ message: "Unauthorized" });

      let cancellationPolicyId = value.cancellationPolicyId;
      if (
        value.cancellationType !== undefined ||
        value.flexibleRefundPercent !== undefined ||
        value.flexibleRefundHours !== undefined
      ) {
        cancellationPolicyId = await CancellationPolicySvc.resolvePolicy({
          cancellationPolicyId: value.cancellationPolicyId,
          cancellationType: value.cancellationType,
          flexibleRefundPercent: value.flexibleRefundPercent,
          flexibleRefundHours: value.flexibleRefundHours,
        });
      }

      const {
        cancellationType: _cType,
        flexibleRefundPercent: _frp,
        flexibleRefundHours: _frh,
        ...validUpdateData
      } = value as any;

      const updateData = {
        ...validUpdateData,
        ...(cancellationPolicyId !== undefined && { cancellationPolicyId }),
      };

      const venue = await VenueSvc.updateVenue({
        id: String(req.params.id),
        requesterId,
        requesterRole,
        data: updateData,
      });
      announceAdminQueueChanged();
      return res
        .status(200)
        .json({ message: "Venue updated successfully", venue });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const safe = fromPrisma(e);
      if (safe) return sendAppError(res, safe);
      const err = e as Error;
      const status =
        err.message === "Unauthorized"
          ? 403
          : err.message === "Venue not found"
            ? 404
            : err.message?.includes("overlaps an existing venue")
              ? 409
              : 400;
      return res
        .status(status)
        .json({ message: err.message || "Failed to update venue" });
    }
  }

  static async deleteVenue(req: Request, res: Response) {
    try {
      const requesterId = req.user?.userId;
      const requesterRole = req.user?.systemRole;
      if (!requesterId)
        return res.status(401).json({ message: "Unauthorized" });

      await VenueSvc.deleteVenue({
        id: String(req.params.id),
        requesterId,
        requesterRole,
      });
      announceAdminQueueChanged();
      return res.status(200).json({ message: "Venue deleted successfully" });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const err = e as Error;
      const status =
        err.message === "Unauthorized"
          ? 403
          : err.message === "Venue not found"
            ? 404
            : 400;
      return res.status(status).json({ message: err.message || err });
    }
  }

  // Public — venues whose service-area polygon covers a given point. Used by
  // "which venues can serve this location" search.
  static async getVenuesNear(req: Request, res: Response) {
    const schema = Joi.object({
      lat: Joi.number().min(-90).max(90).required(),
      lng: Joi.number().min(-180).max(180).required(),
    });

    const { error, value } = schema.validate(req.query);
    if (error) {
      return sendClientError(res, error, 400);
    }

    try {
      const venues = await VenueSvc.getVenuesCoveringPoint(value);
      return res.status(200).json({ venues });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  // Public — id/name/boundary of every other live venue, as a read-only
  // reference layer for the map picker (so a host can see what they'd
  // overlap while drawing, not just find out after submitting).
  // `excludeId` omits the venue currently being edited.
  static async getBoundaries(req: Request, res: Response) {
    const schema = Joi.object({
      excludeId: Joi.string().optional(),
    });

    const { error, value } = schema.validate(req.query);
    if (error) {
      return sendClientError(res, error, 400);
    }

    try {
      const boundaries = await VenueSvc.getReferenceBoundaries(value.excludeId);
      return res.status(200).json({ boundaries });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  // Public — days a venue can't be booked for, within the requested window:
  // manually blocked dates unioned with every live booking's date range. Used
  // by both the citizen's booking calendar (to grey days out) and the venue
  // Foxer's own dashboard (to see demand).
  static async getUnavailableDates(req: Request, res: Response) {
    const schema = Joi.object({
      start: Joi.date().iso().required(),
      end: Joi.date().iso().required(),
    });

    const { error, value } = schema.validate(req.query);
    if (error) {
      return sendClientError(res, error, 400);
    }

    try {
      const result = await VenueSvc.getUnavailableDates(
        req.params.id,
        value.start,
        value.end,
      );
      return res.status(200).json(result);
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  // Normalizes an incoming date to UTC midnight so "block Dec 25" always
  // compares equal to itself regardless of what time of day the request
  // carried — blockedDates is a calendar of days, not timestamps.
  private static toUtcMidnight(date: Date): Date {
    return new Date(
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
    );
  }

  /** The longest range one block or unblock can cover. */
  private static readonly MAX_RANGE_DAYS = 366;

  /** Every UTC day from `start` to `end`, inclusive; null if too long. */
  private static daysBetween(start: Date, end: Date): Date[] | null {
    const days: Date[] = [];
    const cursor = VenueCtrl.toUtcMidnight(start);
    const last = VenueCtrl.toUtcMidnight(end);
    while (cursor <= last) {
      if (days.length >= VenueCtrl.MAX_RANGE_DAYS) return null;
      days.push(new Date(cursor));
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return days;
  }

  /**
   * POST /venues/:id/blocked-dates — `{ date }` blocks one day;
   * `{ startDate, endDate }` blocks every day of the range (inclusive).
   */
  static async blockDate(req: Request, res: Response) {
    const schema = Joi.alternatives().try(
      Joi.object({ date: Joi.date().iso().required() }),
      Joi.object({
        startDate: Joi.date().iso().required(),
        endDate: Joi.date().iso().min(Joi.ref("startDate")).required(),
      }),
    );
    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400);

    const dates =
      "date" in value
        ? [VenueCtrl.toUtcMidnight(value.date)]
        : VenueCtrl.daysBetween(value.startDate, value.endDate);
    if (!dates)
      return res.status(400).json({
        message: `Block at most ${VenueCtrl.MAX_RANGE_DAYS} days at a time`,
      });

    try {
      const requesterId = req.user?.userId;
      if (!requesterId)
        return res.status(401).json({ message: "Unauthorized" });
      const venue = await VenueSvc.addBlockedDates({
        venueId: req.params.id,
        requesterId,
        dates,
      });
      return res.status(200).json({
        message: dates.length > 1 ? "Dates blocked" : "Date blocked",
        venue,
      });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const err = e as Error;
      const status = err.message.includes("Unauthorized")
        ? 403
        : err.message.includes("not found")
          ? 404
          : 400;
      return res.status(status).json({ message: err.message });
    }
  }

  /** DELETE /venues/:id/blocked-dates?start=&end= — unblocks a whole range. */
  static async unblockRange(req: Request, res: Response) {
    const schema = Joi.object({
      start: Joi.date().iso().required(),
      end: Joi.date().iso().min(Joi.ref("start")).required(),
    });
    const { error, value } = schema.validate(req.query, { stripUnknown: true });
    if (error) return sendClientError(res, error, 400);

    const dates = VenueCtrl.daysBetween(value.start, value.end);
    if (!dates)
      return res.status(400).json({
        message: `Unblock at most ${VenueCtrl.MAX_RANGE_DAYS} days at a time`,
      });

    try {
      const requesterId = req.user?.userId;
      if (!requesterId)
        return res.status(401).json({ message: "Unauthorized" });
      const venue = await VenueSvc.removeBlockedDates({
        venueId: req.params.id,
        requesterId,
        dates,
      });
      return res.status(200).json({ message: "Dates unblocked", venue });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const err = e as Error;
      const status = err.message.includes("Unauthorized")
        ? 403
        : err.message.includes("not found")
          ? 404
          : 400;
      return res.status(status).json({ message: err.message });
    }
  }

  static async unblockDate(req: Request, res: Response) {
    const schema = Joi.object({ date: Joi.date().iso().required() });
    const { error, value } = schema.validate({ date: req.params.date });
    if (error) return sendClientError(res, error, 400);

    try {
      const requesterId = req.user?.userId;
      if (!requesterId)
        return res.status(401).json({ message: "Unauthorized" });
      const venue = await VenueSvc.removeBlockedDate({
        venueId: req.params.id,
        requesterId,
        date: VenueCtrl.toUtcMidnight(value.date),
      });
      return res.status(200).json({ message: "Date unblocked", venue });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const err = e as Error;
      const status = err.message.includes("Unauthorized")
        ? 403
        : err.message.includes("not found")
          ? 404
          : 400;
      return res.status(status).json({ message: err.message });
    }
  }

  static getCatalog(_req: Request, res: Response) {
    return res.status(200).json({
      tech: [
        "4K Projector",
        "PA Sound System",
        "LED Screen",
        "Wireless Microphones",
        "Live Streaming Setup",
        "Video Conferencing System",
        "Stage Lighting",
        "Moving Head Lights",
        "DJ Equipment",
        "LED Video Wall",
        "Interactive Touchscreen",
        "Photo Booth",
        "Bluetooth Speaker",
        "Podium with Mic",
      ],
      amenities: [
        "Air Conditioning",
        "Parking",
        "High-Speed WiFi",
        "Restrooms",
        "Catering Kitchen",
        "Bar Area",
        "Elevator Access",
        "Wheelchair Access",
        "Bridal Suite",
        "Dressing Room",
        "Security System",
        "Backup Generator",
        "First Aid Kit",
        "CCTV",
        "Smoking Area",
      ],
      staff: [
        "Security Guard",
        "Janitor",
        "Concierge",
        "Bartender",
        "Parking Attendant",
        "Sound Technician",
        "Lighting Technician",
        "Stage Manager",
        "Emcee",
      ],
      policies: [
        "No smoking indoors",
        "No outside catering without approval",
        "Quiet hours after 10:00 PM",
        "Venue must be cleared after event",
        "No glitter, confetti, or open flames",
        "Event insurance required for large gatherings",
      ],
    });
  }
}
