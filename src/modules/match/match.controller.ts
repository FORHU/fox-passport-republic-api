import { AppError, sendAppError } from "../../utils/errors";
import { Request, Response } from "express";
import Joi from "joi";
import { VALIDATE_ALL, sendValidationError } from "../../utils/validation";
import MatchSvc from "./match.service";
import PaymentSvc from "../payment/payment.service";

export default class MatchController {
  static async createMatch(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        style: Joi.string().allow("", null).default("Own idea"),
        foxerId: Joi.string().required(),
        date: Joi.date().iso().required(),
        endDate: Joi.date()
          .iso()
          .min(Joi.ref("date"))
          .messages({
            "date.min": "The end date can't be before the start date.",
          })
          .optional(),
        guestCount: Joi.number().integer().min(1).required(),
        requestContent: Joi.string().allow("", null).optional(),
        // Ignored (#264 T10.1): the server prices a Match from its Foxers.
        // Accepted so older clients don't get a 400, then dropped here.
        totalAmount: Joi.number().min(0).optional().strip(),
        venueId: Joi.string().uuid().optional(),
      });

      const { error, value } = schema.validate(req.body, VALIDATE_ALL);
      if (error) return sendValidationError(res, error);

      const {
        style,
        date,
        endDate,
        guestCount,
        requestContent,
        venueId,
        foxerId,
      } = value;
      const clientId = req.user?.userId;

      if (!clientId) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const { eventRequest, booking } = await MatchSvc.createMatchRequest({
        clientId,
        foxerId,
        style,
        date: new Date(date),
        endDate: endDate ? new Date(endDate) : undefined,
        guestCount,
        requestContent,
        venueId,
      });

      // Only create a Stripe payment intent when the server-computed total is
      // above 0 (#264 T10.3): a Match with no Foxers yet costs nothing (Q6).
      if (eventRequest.totalAmount.gt(0)) {
        // Amount and currency are the booking's own, worked out by the server.
        const { clientSecret } = await PaymentSvc.createPaymentIntent(
          { bookingId: booking.id, description: `Match Request: ${style}` },
          { userId: clientId },
        );
        return res.status(201).json({
          message: "Match request created",
          bookingId: booking.id,
          clientSecret,
        });
      }

      res.status(201).json({
        message: "Match request created",
        bookingId: booking.id,
        clientSecret: null,
      });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      res.status(500).json({ message: error.message });
    }
  }

  static async getMyMatches(req: Request, res: Response) {
    try {
      const clientId = req.user?.userId;
      if (!clientId) return res.status(401).json({ message: "Unauthorized" });
      const matches = await MatchSvc.getMyMatches(clientId);
      res.status(200).json({ success: true, data: matches });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      res.status(500).json({ message: error.message });
    }
  }

  static async acceptMatch(req: Request, res: Response) {
    try {
      const foxerId = req.user?.userId;
      if (!foxerId) return res.status(401).json({ message: "Unauthorized" });
      await MatchSvc.acceptMatch(req.params.id, foxerId);
      res.status(200).json({ success: true, message: "Match accepted" });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      const status =
        error.message === "Unauthorized"
          ? 403
          : error.message === "Match not found"
            ? 404
            : 400;
      res.status(status).json({ message: error.message });
    }
  }

  static async declineMatch(req: Request, res: Response) {
    try {
      const foxerId = req.user?.userId;
      if (!foxerId) return res.status(401).json({ message: "Unauthorized" });
      const { reason } = req.body;
      await MatchSvc.declineMatch(req.params.id, foxerId, reason);
      res.status(200).json({ success: true, message: "Match declined" });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      const status =
        error.message === "Unauthorized"
          ? 403
          : error.message === "Match not found"
            ? 404
            : 400;
      res.status(status).json({ message: error.message });
    }
  }

  static async getFoxerClientInbox(req: Request, res: Response) {
    try {
      const foxerId = req.user?.userId;
      if (!foxerId) return res.status(401).json({ message: "Unauthorized" });
      const limit = Math.min(parseInt(req.query.limit as string) || 10, 50);
      const offset = parseInt(req.query.offset as string) || 0;
      const result = await MatchSvc.getFoxerClientInbox(foxerId, limit, offset);
      res.status(200).json({ success: true, ...result });
    } catch (e: unknown) {
      if (e instanceof AppError) return sendAppError(res, e);
      const error = e as Error;
      res.status(500).json({ message: error.message });
    }
  }
}
