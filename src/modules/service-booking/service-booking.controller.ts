import { Request, Response } from "express";
import Joi from "joi";
import { can } from "../../types/permissions";
import {
  sendFailure,
  sendServerError,
  sendClientError,
} from "../../utils/errors";
import ServiceBookingSvc from "./service-booking.service";
import { MAX_SERVICE_SESSIONS } from "./service-sessions";

/**
 * api#857: when the service happens. Either `sessions` — separate times, such
 * as two evenings — or, as older apps send, one `scheduledDate` with an
 * optional `endDate`. Not both.
 */
const WHEN = {
  scheduledDate: Joi.string().isoDate(),
  endDate: Joi.string().isoDate(),
  sessions: Joi.array()
    .items(
      Joi.object({
        startAt: Joi.string().isoDate().required(),
        endAt: Joi.string().isoDate().required(),
      }),
    )
    .min(1)
    .max(MAX_SERVICE_SESSIONS),
};
const withWhen = (schema: Joi.ObjectSchema) =>
  schema.xor("scheduledDate", "sessions").oxor("endDate", "sessions").messages({
    "object.missing": "Choose when the service starts, or its sessions.",
    "object.xor": "Send either sessions or scheduledDate, not both.",
    "object.oxor": "Send either sessions or endDate, not both.",
  });

export default class ServiceBookingCtrl {
  // POST /service/bookings
  static async create(req: Request, res: Response) {
    const schema = Joi.object({
      serviceId: Joi.string().required(),
      ...WHEN,
      guestCount: Joi.number().integer().min(1).optional(),
      location: Joi.string().required(),
      notes: Joi.string().allow("").optional(),
      voucherCode: Joi.string().trim().uppercase().allow("").optional(),
      // The total the person was shown, only ever compared (api#850).
      quotedTotal: Joi.number().min(0).optional(),
      // NOTE: totalAmount intentionally not accepted — always server-computed.
    });

    const { error, value } = withWhen(schema).validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const userId = req.user!.userId;
      const booking = await ServiceBookingSvc.create({ ...value, userId });
      return res.status(201).json({ success: true, data: booking });
    } catch (e: unknown) {
      // A date clash or a service that isn't offered answers 409 with its
      // code (AVAILABILITY_CONFLICT / LISTING_UNAVAILABLE); the rest stay 400.
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // GET /service/bookings/price-preview?serviceId=&scheduledDate=&endDate=&voucherCode=
  // or, for separate sessions (api#857), &sessions=[{"startAt":…,"endAt":…}] as JSON.
  static async previewPrice(req: Request, res: Response) {
    const schema = Joi.object({
      serviceId: Joi.string().required(),
      ...WHEN,
      voucherCode: Joi.string().trim().uppercase().allow("").optional(),
    });
    const query: Record<string, unknown> = { ...req.query };
    if (typeof query.sessions === "string") {
      try {
        query.sessions = JSON.parse(query.sessions);
      } catch {
        return res.status(400).json({
          success: false,
          message: "sessions must be a JSON list of { startAt, endAt }.",
        });
      }
    }
    const { error, value } = withWhen(schema).validate(query);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const userId = req.user!.userId;
      const pricing = await ServiceBookingSvc.previewPrice({
        ...value,
        userId,
      });
      return res.status(200).json({ success: true, data: pricing });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // GET /service/bookings/availability?serviceId=xxx[&location=…]
  // `location` is where the citizen's event is — it decides which of the
  // provider's travel days still apply (see provider-schedule).
  static async getAvailability(req: Request, res: Response) {
    const { serviceId, location } = req.query as Record<string, string>;
    if (!serviceId)
      return res
        .status(400)
        .json({ success: false, message: "serviceId is required" });
    try {
      const data = await ServiceBookingSvc.getAvailability(
        serviceId,
        location?.trim() || null,
        req.user?.userId ?? null,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 404, { success: true });
    }
  }

  // GET /service/bookings
  static async getAll(req: Request, res: Response) {
    try {
      const { userId, ownerId, status } = req.query as Record<string, string>;
      const viewerId = req.user!.userId;
      // Admins see every booking. Anyone else sees only bookings they made or
      // that are on their own services — a filter naming someone else is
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
      const bookings = await ServiceBookingSvc.getAll({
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

  // GET /service/bookings/:id
  static async getById(req: Request, res: Response) {
    try {
      const booking = await ServiceBookingSvc.getById(req.params.id);
      const viewerId = req.user!.userId;
      // Only the client, the service's owner or an admin. Anyone else gets the
      // same 404 as a missing booking, so ids can't be probed.
      if (
        booking.userId !== viewerId &&
        booking.service?.ownerId !== viewerId &&
        !can(req.user!, "bookings:read:all")
      ) {
        return res
          .status(404)
          .json({ success: false, message: "Service booking not found" });
      }
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 404, { success: true });
    }
  }

  // POST /service/bookings/:id/confirm
  static async confirmPayment(req: Request, res: Response) {
    const schema = Joi.object({
      transactionId: Joi.string().required(),
      method: Joi.string().required(),
      amount: Joi.number().min(0).optional(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const booking = await ServiceBookingSvc.confirmPayment(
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

  // PATCH /service/bookings/:id/status
  static async updateStatus(req: Request, res: Response) {
    const schema = Joi.object({
      status: Joi.string()
        .valid("pending", "confirmed", "active", "completed", "cancelled")
        .required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const booking = await ServiceBookingSvc.updateStatus(
        req.params.id,
        value.status,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // GET /service/bookings/:id/cancel-preview
  static async previewCancel(req: Request, res: Response) {
    try {
      const preview = await ServiceBookingSvc.previewCancel(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: preview });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  // DELETE /service/bookings/:id
  static async cancel(req: Request, res: Response) {
    try {
      const result = await ServiceBookingSvc.cancelWithRefund(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 400, { success: true });
    }
  }

  // PATCH /service/bookings/:id/confirm-arrival
  static async confirmArrival(req: Request, res: Response) {
    try {
      const booking = await ServiceBookingSvc.confirmArrival(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: booking });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 400, { success: true });
    }
  }

  // PATCH /service/bookings/:id/dispute
  static async dispute(req: Request, res: Response) {
    const { reason } = req.body;
    try {
      const booking = await ServiceBookingSvc.dispute(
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

  // PATCH /service/bookings/:id/provider-cancel
  static async providerCancel(req: Request, res: Response) {
    const schema = Joi.object({
      reason: Joi.string().min(1).required(),
    });

    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400, { success: true });

    try {
      const booking = await ServiceBookingSvc.providerCancel(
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
