import {
  AppError,
  sendAppError,
  sendServerError,
  sendClientError,
} from "../../utils/errors";
import { Request, Response } from "express";
import { maxPriceFilter } from "../../utils/price-filter";
import Joi from "joi";
import { totalPages } from "../../utils/pagination";
import { searchQuery } from "../../utils/search-terms";
import AssetSvc from "./asset.service";
import { can } from "../../types/permissions";
import { withoutRejectionReason } from "../../utils/rejection-reason";
import {
  AssetCondition,
  AssetStatus,
  BillingRate,
  AssetCategory,
} from "@prisma/client";
import { toEnum } from "../../utils/enums";
import { announceAdminQueueChanged } from "../../infrastructure/socket/invalidate";
import { MAX_LISTING_IMAGES } from "../../utils/listing-images";
import {
  descriptionJoi,
  nameJoi,
  priceJoi,
  quantityJoi,
} from "../../utils/limits";

interface CreateAssetPayload {
  category: AssetCategory;
  name: string;
  description: string;
  quantity?: number;
  condition?: AssetCondition;
  price?: number;
  currency?: string;
  billingRate?: BillingRate;
  city?: string;
  state?: string;
  country?: string;
  lat?: number;
  lng?: number;
  imgIds?: string[];
  videoFileId?: string | null;
  status?: AssetStatus;
  cancellationPolicyId?: string;
  venueId?: string;
}

type UpdateAssetPayload = Partial<CreateAssetPayload>;

export default class AssetCtrl {
  //Create Asset Controller
  static async createAsset(req: Request, res: Response) {
    const schema = Joi.object<CreateAssetPayload>({
      category: Joi.string()
        .valid(...Object.values(AssetCategory))
        .required(),
      name: nameJoi().required(),
      // Empty is fine for a draft; the service requires one past draft.
      description: descriptionJoi().allow("").optional(),
      quantity: quantityJoi().optional(),
      condition: Joi.string()
        .valid(...Object.values(AssetCondition))
        .optional(),
      // 0 or omitted is fine for a draft; AssetSvc requires > 0 past draft.
      price: priceJoi().optional(),
      currency: Joi.string().trim().uppercase().length(3).optional(),
      billingRate: Joi.string()
        .valid(...Object.values(BillingRate))
        .optional(),
      city: Joi.string().optional(),
      state: Joi.string().optional(),
      country: Joi.string().optional(),
      lat: Joi.number().optional(),
      lng: Joi.number().optional(),
      // Empty is fine for a draft; AssetSvc requires an image past draft.
      imgIds: Joi.array()
        .items(Joi.string())
        .max(MAX_LISTING_IMAGES)
        .default([]),
      // One optional video beside the photos; null removes it.
      videoFileId: Joi.string().uuid().allow(null).optional(),
      status: Joi.string()
        .valid(...Object.values(AssetStatus))
        .optional(),
      cancellationPolicyId: Joi.string().uuid().optional(),
    });

    const { error, value } = schema.validate(req.body, { stripUnknown: true });
    if (error) {
      return sendClientError(res, error, 400);
    }

    try {
      // ownerId comes from the authenticated user's JWT token
      const ownerId = req.user?.userId;
      if (!ownerId) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const asset = await AssetSvc.createAsset({
        ownerId: String(ownerId),
        ...value,
      });
      announceAdminQueueChanged();
      return res
        .status(201)
        .json({ message: "Asset created successfully", asset });
    } catch (e: unknown) {
      const error = e as Error;
      if (error?.message?.startsWith("Category with slug")) {
        return sendClientError(res, error, 404);
      }
      return sendClientError(res, error, 400);
    }
  }

  //READ Assets Controller with optional query parameters for filtering by ownerId and categoryId
  static async getAssets(req: Request, res: Response) {
    try {
      const { ownerId, category, city, page, limit } = req.query;
      // An unrecognised category drops the filter instead of reaching Prisma,
      // which would reject it and turn a bad query string into a 500.
      const assetCategory = toEnum(AssetCategory, category);

      const { assets, total } = await AssetSvc.getAssets({
        ...(ownerId && { ownerId: String(ownerId) }),
        ...(assetCategory && { category: assetCategory }),
        ...(city && { city: String(city) }),
        page: page ? Number(page) : undefined,
        limit: limit ? Math.min(Number(limit), 50) : undefined,
      });

      // The owner and the admins see why a listing was rejected (D6).
      const ownerView =
        !!ownerId &&
        (req.user?.userId === String(ownerId) ||
          (!!req.user && can(req.user, "queue:read")));
      return res.status(200).json({
        assets: ownerView ? assets : withoutRejectionReason(assets),
        total,
      });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error);
    }
  }

  // Public browse for the search page — item-level pagination (city matches the
  // owner's city, price filters the item itself; only Provider-owned assets).
  static async browseAssets(req: Request, res: Response) {
    try {
      const { city, maxPrice, page, limit, q, category } = req.query;
      const parsedLimit = limit ? Math.min(Number(limit), 50) : 10;
      const parsedPage = page ? Number(page) : 1;
      const term = searchQuery(q);
      // An unrecognised category drops the filter instead of reaching Prisma.
      const categoryFilter = toEnum(AssetCategory, category);

      const { assets, total } = await AssetSvc.browseAssets({
        ...(city && { ownerCity: String(city) }),
        maxPrice: maxPriceFilter(maxPrice),
        ...(term && { q: term }),
        ...(categoryFilter && { category: categoryFilter }),
        page: parsedPage,
        limit: parsedLimit,
      });

      return res.status(200).json({
        success: true,
        data: assets,
        pagination: {
          page: parsedPage,
          limit: parsedLimit,
          total,
          totalPages: totalPages(total, parsedLimit),
        },
      });
    } catch (e: unknown) {
      const error = e as Error;
      return sendServerError(res, error, { success: true });
    }
  }

  //READ Asset by ID Controller
  static async getAssetById(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const idNum = String(id);
      if (!id || typeof id !== "string") {
        return res.status(400).json({ message: "Invalid asset id" });
      }

      const asset = await AssetSvc.getAssetById(idNum, {
        viewerId: req.user?.userId,
        canSeeAny: req.user ? can(req.user, "queue:read") : false,
      });
      return res.status(200).json({ asset });
    } catch (e: unknown) {
      const error = e as Error;
      return sendClientError(res, error, 404);
    }
  }

  //UPDATE Asset Controller - allows partial updates; validates fields if provided; checks ownership before updating
  static async updateAsset(req: Request, res: Response) {
    // request body may include any subset of fields; when `images` is
    const schema = Joi.object<UpdateAssetPayload>({
      category: Joi.string()
        .valid(...Object.values(AssetCategory))
        .optional(),
      name: nameJoi().optional(),
      description: descriptionJoi().optional(),
      quantity: quantityJoi().optional(),
      price: priceJoi().optional(),
      currency: Joi.string().trim().uppercase().length(3).optional(),
      billingRate: Joi.string()
        .valid(...Object.values(BillingRate))
        .optional(),
      condition: Joi.string()
        .valid(...Object.values(AssetCondition))
        .optional(),
      city: Joi.string().optional(),
      state: Joi.string().optional(),
      country: Joi.string().optional(),
      lat: Joi.number().optional(),
      lng: Joi.number().optional(),
      status: Joi.string()
        .valid(...Object.values(AssetStatus))
        .optional(),
      // Replaces the listing's images; omit it to leave them as they are.
      imgIds: Joi.array()
        .items(Joi.string())
        .min(1)
        .max(MAX_LISTING_IMAGES)
        .optional(),
      // One optional video beside the photos; null removes it.
      videoFileId: Joi.string().uuid().allow(null).optional(),
      cancellationPolicyId: Joi.string().uuid().optional(),
    }).min(1);

    const { error, value } = schema.validate(req.body, { stripUnknown: true });
    if (error) {
      return sendClientError(res, error, 400);
    }

    try {
      const { id } = req.params;
      if (!id || typeof id !== "string") {
        return res.status(400).json({ message: "Invalid asset id" });
      }

      const ownerId = req.user?.userId;
      if (!ownerId) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const asset = await AssetSvc.updateAsset(
        String(id),
        String(ownerId),
        value,
      );
      announceAdminQueueChanged();
      return res
        .status(200)
        .json({ message: "Asset updated successfully", asset });
    } catch (e: unknown) {
      // An owner status move refused by asset-status.ts keeps its 403 (api#745).
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      return sendClientError(res, error, 400);
    }
  }

  //DELETE Asset Controller - checks ownership before deleting
  static async deleteAsset(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const requesterId = req.user?.userId;

      if (!requesterId) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const result = await AssetSvc.deleteAsset(
        String(id),
        String(requesterId),
      );
      announceAdminQueueChanged();
      return res.status(200).json(result);
    } catch (e: unknown) {
      const error = e as Error;
      const status = error.message.includes("authorized") ? 403 : 400;
      return res.status(status).json({ message: error.message || error });
    }
  }
}
