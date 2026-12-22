import { Request, Response } from "express";
import Joi from "joi";
import { can } from "../../types/permissions";
import {
  sendFailure,
  sendServerError,
  sendClientError,
} from "../../utils/errors";
import AssetBookingSvc from "./asset-booking.service";

/** The most units one booking can ask for (mobile#382). The app caps its field at the same number. */
export const BOOKING_QUANTITY_MAX = 999;

/**
 * How many units to book: a whole number from 1 up to the maximum. A decimal, a
 * negative number or zero, text, or more than the maximum is refused here,
 * whatever the app lets a person type.
 */
export const bookingQuantity = () =>
  Joi.number().integer().min(1).max(BOOKING_QUANTITY_MAX).required();

export default class AssetBookingCtrl {
  // POST /asset/bookings
  static async create(req: Request, res: Response) {
    const schema = Joi.object({
      assetId: Joi.string().required(),
      startDate: Joi.string().isoDate().required(),
      endDate: Joi.string().isoDate().required(),
      quantity: bookingQuantity(),
      fulfillmentType: Joi.string().valid("delivery", "pickup").required(),
      deliveryAddress: Joi.string().when("fulfillmentType", {
        is: "delivery",
        then: Joi.required(),
        otherwise: Joi.optional().allow(""),
      }),
      notes: Joi.string().allow("").optional(),
      voucherCode: Joi.string().trim().uppercase().allow("").optional(),
      // The total the person was shown, only ever compared (api#850).
      quotedTotal: Joi.number().min(0).optional(),
      // NOTE: totalAmount intentionally not accepted — always server-computed.
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const userId = req.user!.userId;
      const booking = await AssetBookingSvc.create({ ...value, userId });
      return res.status(201).json({ success: true, data: booking });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // GET /asset/bookings/price-preview?assetId=&startDate=&endDate=&quantity=&voucherCode=
  static async previewPrice(req: Request, res: Response) {
    const schema = Joi.object({
      assetId: Joi.string().required(),
      startDate: Joi.string().isoDate().required(),
      endDate: Joi.string().isoDate().required(),
      quantity: bookingQuantity(),
      voucherCode: Joi.string().trim().uppercase().allow("").optional(),
    });
    const { error, value } = schema.validate(req.query);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const userId = req.user!.userId;
      const pricing = await AssetBookingSvc.previewPrice({ ...value, userId });
      return res.status(200).json({ success: true, data: pricing });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // GET /asset/bookings/availability?assetId=xxx
  static async getAvailability(req: Request, res: Response) {
    const { assetId } = req.query as Record<string, string>;
    if (!assetId)
      return res
        .status(400)
        .json({ success: false, message: "assetId is required" });
    try {
      const data = await AssetBookingSvc.getAvailability(assetId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 404, { success: true });
    }
  }

  // GET /asset/bookings
  static async getAll(req: Request, res: Response) {
    try {
      const { userId, ownerId, status } = req.query as Record<string, string>;
      const viewerId = req.user!.userId;
      // Admins see every booking. Anyone else sees only bookings they made or
      // that are on their own listings — a filter naming someone else is
      // refused rather than quietly narrowed.
      const isAdmin = can(req.user!, "bookings:read:all");
      if (
        !isAdmin &&
        ((userId && userId !== viewerId) || (ownerId && ownerId !== viewerId))
      ) {
        return res.status(403).json({
          success: false,
          message: "You can only list your own bookings",
        });
      }
      const bookings = await AssetBookingSvc.getAll({
        userId,
        ownerId,
        status,
        participantId: !isAdmin && !userId && !ownerId ? viewerId : undefined,
      });
      return res.status(200).json({ success: true, data: bookings });
    } catch (e: unknown) {
      const err = e as Error;
      return sendServerError(res, err, { success: true });
    }
  }

  // GET /asset/bookings/:id
  static async getById(req: Request, res: Response) {
    try {
      const booking = await AssetBookingSvc.getById(req.params.id);
      const viewerId = req.user!.userId;
      // Only the renter, the asset's owner or an admin. Anyone else gets the
      // same 404 as a missing booking, so ids can't be probed.
      if (
        booking.userId !== viewerId &&
        booking.asset?.ownerId !== viewerId &&
        !can(req.user!, "bookings:read:all")
      ) {
        return res
          .status(404)
          .json({ success: false, message: "Asset booking not found" });
      }
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 404, { success: true });
    }
  }

  // POST /asset/bookings/:id/confirm
  static async confirmPayment(req: Request, res: Response) {
    const schema = Joi.object({
      transactionId: Joi.string().required(),
      method: Joi.string().required(),
      amount: Joi.number().min(0).optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const booking = await AssetBookingSvc.confirmPayment(
        req.params.id,
        value.transactionId,
        value.method,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // PATCH /asset/bookings/:id/status
  static async updateStatus(req: Request, res: Response) {
    const schema = Joi.object({
      status: Joi.string()
        .valid("pending", "confirmed", "active", "completed", "cancelled")
        .required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const booking = await AssetBookingSvc.updateStatus(
        req.params.id,
        value.status,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // GET /asset/bookings/:id/cancel-preview
  static async previewCancel(req: Request, res: Response) {
    try {
      const preview = await AssetBookingSvc.previewCancel(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: preview });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // DELETE /asset/bookings/:id
  static async cancel(req: Request, res: Response) {
    try {
      const result = await AssetBookingSvc.cancelWithRefund(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 400, { success: true });
    }
  }

  // PATCH /asset/bookings/:id/confirm-arrival
  static async confirmArrival(req: Request, res: Response) {
    try {
      const booking = await AssetBookingSvc.confirmArrival(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 400, { success: true });
    }
  }

  // PATCH /asset/bookings/:id/dispute
  static async dispute(req: Request, res: Response) {
    const { reason } = req.body;
    try {
      const booking = await AssetBookingSvc.dispute(
        req.params.id,
        req.user!.userId,
        reason,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 400, { success: true });
    }
  }

  // PATCH /asset/bookings/:id/provider-cancel
  static async providerCancel(req: Request, res: Response) {
    const schema = Joi.object({
      reason: Joi.string().min(1).required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const booking = await AssetBookingSvc.providerCancel(
        req.params.id,
        req.user!.userId,
        value.reason,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 400, { success: true });
    }
  }
}
