import { sendClientError, sendFailure } from "../../utils/errors";
import { Request, Response } from "express";
import Joi from "joi";
import BookingEditRequestSvc from "./booking-edit-request.service";
import { can } from "../../types/permissions";
import { MAX_SERVICE_SESSIONS } from "../service-booking/service-sessions";

const change = {
  bookingKind: Joi.string().valid("asset", "service", "booking").required(),
  bookingId: Joi.string().required(),
  proposedQuantity: Joi.number().integer().min(1).optional(),
  proposedGuestCount: Joi.number().integer().min(1).optional(),
  proposedStartDate: Joi.string().isoDate().optional(),
  proposedEndDate: Joi.string().isoDate().optional(),
  // api#910: a service booking's sessions after the change, all of them.
  proposedSessions: Joi.array()
    .items(
      Joi.object({
        startAt: Joi.string().isoDate().required(),
        endAt: Joi.string().isoDate().required(),
      }),
    )
    .min(1)
    .max(MAX_SERVICE_SESSIONS)
    .optional(),
};

/**
 * A failure the service raised with its own status and code (a change that
 * can't be made, a payment not finished) is answered with them (api#912); a
 * plain Error keeps its message and a 400.
 */
export default class BookingEditRequestCtrl {
  // POST /booking-edit-requests/preview
  static async preview(req: Request, res: Response) {
    const { error, value } = Joi.object(change).validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const quote = await BookingEditRequestSvc.preview({
        ...value,
        requestedById: req.user!.userId,
      });
      return res.status(200).json({ success: true, data: quote });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // GET /booking-edit-requests/breakdown?bookingKind=&bookingId=
  static async breakdown(req: Request, res: Response) {
    const { error, value } = Joi.object({
      bookingKind: change.bookingKind,
      bookingId: change.bookingId,
    }).validate(req.query);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const data = await BookingEditRequestSvc.breakdown(
        value.bookingKind,
        value.bookingId,
        req.user!.userId,
        can(req.user!, "bookings:read:all"),
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // POST /booking-edit-requests
  static async create(req: Request, res: Response) {
    const schema = Joi.object({
      ...change,
      reason: Joi.string().allow("").optional(),
      quotedDelta: Joi.number().optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const request = await BookingEditRequestSvc.create({
        ...value,
        requestedById: req.user!.userId,
      });
      return res.status(201).json({ success: true, data: request });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // GET /booking-edit-requests?bookingKind=&bookingId=
  static async getForBooking(req: Request, res: Response) {
    const { bookingKind, bookingId } = req.query as Record<string, string>;
    if (
      bookingKind !== "asset" &&
      bookingKind !== "service" &&
      bookingKind !== "booking"
    ) {
      return res.status(400).json({
        success: false,
        message: "bookingKind must be asset, service, or booking",
      });
    }
    if (!bookingId) {
      return res
        .status(400)
        .json({ success: false, message: "bookingId is required" });
    }

    try {
      const request = await BookingEditRequestSvc.getForBooking(
        bookingKind,
        bookingId,
        req.user!.userId,
        can(req.user!, "bookings:read:all"),
      );
      return res.status(200).json({ success: true, data: request });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // PATCH /booking-edit-requests/:id/approve
  static async approve(req: Request, res: Response) {
    try {
      const request = await BookingEditRequestSvc.approve(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: request });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // PATCH /booking-edit-requests/:id/decline
  static async decline(req: Request, res: Response) {
    const { declineReason } = req.body;
    try {
      const request = await BookingEditRequestSvc.decline(
        req.params.id,
        req.user!.userId,
        declineReason,
      );
      return res.status(200).json({ success: true, data: request });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // PATCH /booking-edit-requests/:id/withdraw
  static async withdraw(req: Request, res: Response) {
    try {
      const request = await BookingEditRequestSvc.withdraw(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: request });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // POST /booking-edit-requests/:id/confirm-delta-payment
  static async confirmDeltaPayment(req: Request, res: Response) {
    try {
      const request = await BookingEditRequestSvc.confirmDeltaPayment(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: request });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }
}
