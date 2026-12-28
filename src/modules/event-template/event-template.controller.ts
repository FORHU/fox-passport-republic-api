import {
  AppError,
  sendAppError,
  sendServerError,
  sendClientError,
} from "../../utils/errors";
import { maxPriceFilter } from "../../utils/price-filter";
import { Request, Response } from "express";
import Joi from "joi";
import { totalPages } from "../../utils/pagination";
import EventTemplateSvc from "./event-template.service";
import {
  EventCategory,
  MatchDeclineReason,
  PackageBilling,
  Prisma,
} from "@prisma/client";
import { announceAdminQueueChanged } from "../../infrastructure/socket/invalidate";
import WaitlistSvc from "../waitlist/waitlist.service";
import {
  EVENT_DESCRIPTION_MAX,
  descriptionJoi,
  nameJoi,
  priceJoi,
  quantityJoi,
} from "../../utils/limits";

/** Prisma's messages describe the query, not the request: never send them on. */
const isPrismaError = (e: unknown) =>
  e instanceof Prisma.PrismaClientKnownRequestError ||
  e instanceof Prisma.PrismaClientUnknownRequestError ||
  e instanceof Prisma.PrismaClientValidationError;

export default class EventTemplateCtrl {
  static async createTemplate(req: Request, res: Response) {
    const schema = Joi.object({
      name: nameJoi().required(),
      // Blank is a draft without one yet (spaces trim to "").
      description: descriptionJoi(EVENT_DESCRIPTION_MAX).allow("").optional(),
      category: Joi.string()
        .valid(...Object.values(EventCategory))
        .required(),
      isPublic: Joi.boolean().optional(),
      imgIds: Joi.array().items(Joi.string().uuid()).max(5).optional(),
      // One optional video beside the photos; null removes it.
      videoFileId: Joi.string().uuid().allow(null).optional(),
      targetCity: Joi.string().optional(),
      targetState: Joi.string().optional(),
      targetCountry: Joi.string().optional(),
      lat: Joi.number().optional(),
      lng: Joi.number().optional(),
      // Retired (#264 T6.1): the EventFoxer's one rate is set at
      // PUT /v1/profile/commission. Still accepted so older clients don't get a
      // 400, but dropped here and never saved.
      hostMarkupPct: Joi.number().min(0).max(100).optional().strip(),
      maxAttendees: quantityJoi().optional(),
      // Per day (the default) or once for the whole event (api#858).
      billing: Joi.string()
        .valid(...Object.values(PackageBilling))
        .optional(),
      // What a per-event package sells for, fees included.
      eventPrice: priceJoi().greater(0).allow(null).optional(),
      // Booking windows (api#675), ISO dates in UTC; the service checks them
      // as a pair.
      priorityOpenAt: Joi.date().iso().allow(null).optional(),
      publicOpenAt: Joi.date().iso().allow(null).optional(),
      cancellationPolicyId: Joi.string().uuid().optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400);

    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const template = await EventTemplateSvc.createTemplate({
        ownerId,
        ...value,
      });
      announceAdminQueueChanged();
      return res
        .status(201)
        .json({ message: "Template created successfully", template });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      if (isPrismaError(e)) return sendServerError(res, e);
      const error = e as Error;
      return sendClientError(res, error, 400);
    }
  }

  static async updateTemplate(req: Request, res: Response) {
    const schema = Joi.object({
      name: nameJoi().optional(),
      description: descriptionJoi(EVENT_DESCRIPTION_MAX).allow("").optional(),
      category: Joi.string()
        .valid(...Object.values(EventCategory))
        .optional(),
      isPublic: Joi.boolean().optional(),
      imgIds: Joi.array().items(Joi.string().uuid()).max(5).optional(),
      // One optional video beside the photos; null removes it.
      videoFileId: Joi.string().uuid().allow(null).optional(),
      targetCity: Joi.string().optional(),
      targetState: Joi.string().optional(),
      targetCountry: Joi.string().optional(),
      lat: Joi.number().optional(),
      lng: Joi.number().optional(),
      // The host chose this pin just now: needed once the package has left a
      // private Place (api#840).
      confirmPin: Joi.boolean().optional(),
      // Retired (#264 T6.1): the EventFoxer's one rate is set at
      // PUT /v1/profile/commission. Still accepted so older clients don't get a
      // 400, but dropped here and never saved.
      hostMarkupPct: Joi.number().min(0).max(100).optional().strip(),
      maxAttendees: quantityJoi().allow(null).optional(),
      billing: Joi.string()
        .valid(...Object.values(PackageBilling))
        .optional(),
      eventPrice: priceJoi().greater(0).allow(null).optional(),
      // Booking windows (api#675); null clears one. The service checks the
      // pair the package will hold after the save.
      priorityOpenAt: Joi.date().iso().allow(null).optional(),
      publicOpenAt: Joi.date().iso().allow(null).optional(),
      cancellationPolicyId: Joi.string().uuid().optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400);

    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const template = await EventTemplateSvc.updateTemplate({
        id: req.params.id,
        ownerId,
        data: value,
      });
      announceAdminQueueChanged();
      return res
        .status(200)
        .json({ message: "Template updated successfully", template });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      if (isPrismaError(e)) return sendServerError(res, e);
      const error = e as Error;
      const status = error.message.includes("Unauthorized")
        ? 403
        : error.message.includes("not found")
          ? 404
          : 400;
      return res.status(status).json({ message: error.message });
    }
  }

  static async getTrending(req: Request, res: Response) {
    try {
      const { category, limit } = req.query;
      if (!category)
        return res.status(400).json({ message: "category is required" });
      const templates = await EventTemplateSvc.findTrendingByCategory(
        category as string,
        limit ? parseInt(limit as string, 10) : 4,
      );
      return res.status(200).json({ templates });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  static async getTemplates(req: Request, res: Response) {
    try {
      const { ownerId, isPublic, category, city, targetCity, page, limit } =
        req.query;
      const { templates, total } = await EventTemplateSvc.getTemplatesForViewer(
        {
          ownerId: ownerId as string,
          isPublic:
            isPublic === "true"
              ? true
              : isPublic === "false"
                ? false
                : undefined,
          category: category as string | undefined,
          city: (city ?? targetCity) as string | undefined,
          page: page ? Number(page) : undefined,
          limit: limit ? Math.min(Number(limit), 50) : undefined,
        },
        req.user!,
      );
      return res.status(200).json({ templates, total });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  // Public — no auth required, searchable browse for the public /search page
  static async browsePublic(req: Request, res: Response) {
    try {
      const { category, targetCity, city, maxPrice, isPublic, page, limit, q } =
        req.query;
      const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
      const limitNum = limit ? Math.min(Number(limit), 50) : 50;

      const result = await EventTemplateSvc.getPublicTemplatesLite({
        category: category as string | undefined,
        targetCity: targetCity as string | undefined,
        city: city as string | undefined,
        maxPrice: maxPriceFilter(maxPrice),
        isPublic:
          isPublic === "false" ? false : isPublic === "true" ? true : undefined,
        q: typeof q === "string" && q.trim() ? q.trim() : undefined,
        page: pageNum,
        limit: limitNum,
      });
      return res.status(200).json({
        success: true,
        data: result.templates,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total: result.total,
          totalPages: totalPages(result.total, limitNum),
        },
      });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  // Public single template by ID — no auth required
  static async browsePublicById(req: Request, res: Response) {
    try {
      const template = await EventTemplateSvc.getTemplateById(req.params.id);
      if (!template.isPublic) {
        return res.status(404).json({ message: "Template not found" });
      }
      // How full it is, so the app can offer the waitlist (api#865). Spots
      // held for the waitlist count as taken.
      const currentAttendees = template.maxAttendees
        ? await WaitlistSvc.takenSpots(template.id)
        : 0;
      return res
        .status(200)
        .json({ success: true, data: { ...template, currentAttendees } });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendClientError(res, error, 404);
    }
  }

  static async getTemplateById(req: Request, res: Response) {
    try {
      const template = await EventTemplateSvc.getTemplateForViewer(
        req.params.id,
        req.user!,
      );
      return res.status(200).json({ template });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendClientError(res, error, 404);
    }
  }

  static async attachAsset(req: Request, res: Response) {
    const schema = Joi.object({
      assetId: Joi.string().optional(),
      quantity: quantityJoi().optional(),
      description: descriptionJoi().optional(),
      matchedAt: Joi.date().optional(),
      date: Joi.date().optional(),
      // Ignored (#264 C6): an item is priced at its Foxer's own price, never
      // one the EventFoxer sends. Accepted so older clients don't get a 400.
      agreedPrice: priceJoi().optional().strip(),
      isOptional: Joi.boolean().optional(),
    }).or("assetId", "description");

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400);

    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const result = await EventTemplateSvc.attachAsset(
        req.params.id,
        ownerId,
        value.assetId,
        value.quantity,
        value.description,
        value.matchedAt,
        value.date,
        value.agreedPrice,
        value.isOptional,
      );
      await EventTemplateSvc.recordItemChange(
        ownerId,
        req.params.id,
        "add",
        "asset",
        value.assetId,
        value.description,
      );
      return res.status(200).json({ message: "Asset attached", result });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return res
        .status(error.message.includes("Unauthorized") ? 403 : 400)
        .json({ message: error.message });
    }
  }

  // GET /event-templates/:id/history — the package's History, owner only.
  static async history(req: Request, res: Response) {
    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const entries = await EventTemplateSvc.history(req.params.id, ownerId);
      return res.status(200).json({ success: true, data: entries });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /**
   * Makes a package line optional or required (api#459), keeping the line
   * and its Supplier's answer. `kind` comes from the route.
   */
  static setLineOptional(kind: "asset" | "service" | "venue") {
    return async (req: Request, res: Response) => {
      const { error, value } = Joi.object({
        isOptional: Joi.boolean().required(),
      }).validate(req.body);
      if (error) return sendClientError(res, error, 400);
      try {
        const ownerId = req.user?.userId;
        if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
        const result = await EventTemplateSvc.setLineOptional(
          req.params.id,
          ownerId,
          kind,
          req.params.itemId,
          value.isOptional,
        );
        return res.status(200).json({ success: true, data: result });
      } catch (e: unknown) {
        if (e instanceof AppError) return sendAppError(res, e);
        const err = e as Error;
        return res
          .status(err.message.includes("Unauthorized") ? 403 : 400)
          .json({ message: err.message });
      }
    };
  }

  static async removeAsset(req: Request, res: Response) {
    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const result = await EventTemplateSvc.removeAsset(
        req.params.id,
        ownerId,
        req.params.assetId,
      );
      await EventTemplateSvc.recordItemChange(
        ownerId,
        req.params.id,
        "remove",
        "asset",
        req.params.assetId,
      );
      return res.status(200).json(result);
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return res
        .status(error.message.includes("Unauthorized") ? 403 : 400)
        .json({ message: error.message });
    }
  }

  static async attachService(req: Request, res: Response) {
    const schema = Joi.object({
      serviceId: Joi.string().optional(),
      description: descriptionJoi().optional(),
      matchedAt: Joi.date().optional(),
      date: Joi.date().optional(),
      // Ignored (#264 C6): an item is priced at its Foxer's own price, never
      // one the EventFoxer sends. Accepted so older clients don't get a 400.
      agreedPrice: priceJoi().optional().strip(),
      isOptional: Joi.boolean().optional(),
    }).or("serviceId", "description");

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400);

    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const result = await EventTemplateSvc.attachService(
        req.params.id,
        ownerId,
        value.serviceId,
        value.description,
        value.matchedAt,
        value.date,
        value.agreedPrice,
        value.isOptional,
      );
      await EventTemplateSvc.recordItemChange(
        ownerId,
        req.params.id,
        "add",
        "service",
        value.serviceId,
        value.description,
      );
      return res.status(200).json({ message: "Service attached", result });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return res
        .status(error.message.includes("Unauthorized") ? 403 : 400)
        .json({ message: error.message });
    }
  }

  static async removeService(req: Request, res: Response) {
    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const result = await EventTemplateSvc.removeService(
        req.params.id,
        ownerId,
        req.params.serviceId,
      );
      await EventTemplateSvc.recordItemChange(
        ownerId,
        req.params.id,
        "remove",
        "service",
        req.params.serviceId,
      );
      return res.status(200).json(result);
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return res
        .status(error.message.includes("Unauthorized") ? 403 : 400)
        .json({ message: error.message });
    }
  }

  static async attachVenue(req: Request, res: Response) {
    const schema = Joi.object({
      venueId: Joi.string().optional(),
      description: descriptionJoi().optional(),
      matchedAt: Joi.date().optional(),
      date: Joi.date().optional(),
      // Ignored (#264 C6): an item is priced at its Foxer's own price, never
      // one the EventFoxer sends. Accepted so older clients don't get a 400.
      agreedPrice: priceJoi().optional().strip(),
      isOptional: Joi.boolean().optional(),
    }).or("venueId", "description");

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400);

    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const result = await EventTemplateSvc.attachVenue(
        req.params.id,
        ownerId,
        value.venueId,
        value.description,
        value.matchedAt,
        value.date,
        value.agreedPrice,
        value.isOptional,
      );
      if (!("alreadyAttached" in result)) {
        await EventTemplateSvc.recordItemChange(
          ownerId,
          req.params.id,
          "add",
          "venue",
          value.venueId,
          value.description,
        );
      }
      return res.status(200).json({ message: "Venue attached", result });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return res
        .status(error.message.includes("Unauthorized") ? 403 : 400)
        .json({ message: error.message });
    }
  }

  /** Holds the package at one of the owner's own Places (api#520). */
  static async setPlace(req: Request, res: Response) {
    const { error, value } = Joi.object({
      placeId: Joi.string().required(),
    }).validate(req.body);
    if (error) return sendClientError(res, error, 400);
    try {
      const result = await EventTemplateSvc.setPlace(
        req.params.id,
        req.user!.userId,
        value.placeId,
      );
      return res.status(200).json({ message: "Place set", result });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const err = e as Error;
      return res
        .status(err.message.includes("Unauthorized") ? 403 : 400)
        .json({ message: err.message });
    }
  }

  static async clearPlace(req: Request, res: Response) {
    try {
      const result = await EventTemplateSvc.clearPlace(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ message: "Place removed", result });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const err = e as Error;
      return res
        .status(err.message.includes("Unauthorized") ? 403 : 400)
        .json({ message: err.message });
    }
  }

  static async removeVenue(req: Request, res: Response) {
    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const result = await EventTemplateSvc.removeVenue(
        req.params.id,
        ownerId,
        req.params.venueId,
      );
      await EventTemplateSvc.recordItemChange(
        ownerId,
        req.params.id,
        "remove",
        "venue",
        req.params.venueId,
      );
      return res.status(200).json(result);
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return res
        .status(error.message.includes("Unauthorized") ? 403 : 400)
        .json({ message: error.message });
    }
  }

  static async submitTemplate(req: Request, res: Response) {
    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const template = await EventTemplateSvc.submitTemplate(
        req.params.id,
        ownerId,
      );
      announceAdminQueueChanged();
      return res
        .status(200)
        .json({ message: "Template submitted for review", template });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      if (error.message.includes("not found"))
        return sendClientError(res, error, 404);
      if (error.message.includes("Unauthorized"))
        return sendClientError(res, error, 403);
      return sendClientError(res, error, 400);
    }
  }

  static async deleteTemplate(req: Request, res: Response) {
    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const result = await EventTemplateSvc.deleteTemplate(
        req.params.id,
        ownerId,
      );
      announceAdminQueueChanged();
      return res.status(200).json(result);
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return res
        .status(error.message.includes("Unauthorized") ? 403 : 400)
        .json({ message: error.message });
    }
  }

  static async matchSearch(req: Request, res: Response) {
    try {
      const { templateId, type, scope, category } = req.query;
      const results = await EventTemplateSvc.matchSearch({
        templateId: templateId as string,
        type: type as string,
        scope: (scope as string) || "state",
        category: category as string,
      });
      return res.status(200).json(results);
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendClientError(res, error, 400);
    }
  }

  static async matchItem(req: Request, res: Response) {
    const schema = Joi.object({
      itemId: Joi.string().required(),
      type: Joi.string().valid("asset", "service", "venue").required(),
      providerId: Joi.string().required(),
      forceMatch: Joi.boolean().optional(),
      description: descriptionJoi().optional(),
      matchedAt: Joi.date().optional(),
      date: Joi.date().optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400);

    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const result = await EventTemplateSvc.matchItem({
        templateId: req.params.id,
        ownerId,
        ...value,
      });
      return res
        .status(200)
        .json({ message: "Item matched successfully", result });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return res
        .status(error.message.includes("Unauthorized") ? 403 : 400)
        .json({ message: error.message });
    }
  }

  static async getOutgoingMatchRequests(req: Request, res: Response) {
    try {
      const ownerId = req.user?.userId;
      if (!ownerId) return res.status(401).json({ message: "Unauthorized" });
      const data = await EventTemplateSvc.getOutgoingMatchRequests(ownerId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  static async getIncomingMatchRequests(req: Request, res: Response) {
    try {
      const userId = req.user?.userId;
      if (!userId) return res.status(401).json({ message: "Unauthorized" });
      const data = await EventTemplateSvc.getIncomingMatchRequests(userId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  /**
   * The whole package, as the Supplier asked to join it previews it before
   * answering (api#600). `type` says which kind of line `matchId` is.
   */
  static async getMatchPreview(req: Request, res: Response) {
    const { error, value } = Joi.object({
      type: Joi.string().valid("asset", "service", "venue").required(),
    }).validate(req.query, { allowUnknown: true });
    if (error) return sendClientError(res, error, 400);
    try {
      const data = await EventTemplateSvc.getMatchPreview({
        matchId: req.params.matchId,
        type: value.type,
        supplierId: req.user!.userId,
      });
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  /** A Supplier leaves a package they joined, with a reason (api#461). */
  static async leaveMatch(req: Request, res: Response) {
    const { error, value } = Joi.object({
      type: Joi.string().valid("asset", "service", "venue").required(),
      reason: Joi.string()
        .valid(...Object.values(MatchDeclineReason))
        .required(),
      note: Joi.string().trim().max(300).allow("").optional(),
    }).validate(req.body);
    if (error) return sendClientError(res, error, 400);
    try {
      const result = await EventTemplateSvc.leaveMatch({
        matchId: req.params.matchId,
        supplierId: req.user!.userId,
        ...value,
      });
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      return res.status(400).json({ message: (e as Error).message });
    }
  }

  static async respondToMatch(req: Request, res: Response) {
    const schema = Joi.object({
      type: Joi.string().valid("asset", "service", "venue").required(),
      status: Joi.string().valid("accepted", "declined").required(),
      // A decline names why (api#447); the service checks it is given.
      reason: Joi.string()
        .valid(...Object.values(MatchDeclineReason))
        .optional(),
      note: Joi.string().trim().max(300).allow("").optional(),
    });
    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400);

    try {
      const responderId = req.user?.userId;
      if (!responderId)
        return res.status(401).json({ message: "Unauthorized" });
      const result = await EventTemplateSvc.respondToMatch({
        matchId: req.params.matchId,
        responderId,
        ...value,
      });
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return res
        .status(error.message.includes("unauthorized") ? 403 : 400)
        .json({ message: error.message });
    }
  }

  static async getRecommendations(req: Request, res: Response) {
    try {
      const data = await EventTemplateSvc.getRecommendations();
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const err = e as Error;
      return sendServerError(res, err, { success: true });
    }
  }
}
