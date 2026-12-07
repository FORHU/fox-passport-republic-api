import { Request, Response } from "express";
import Joi from "joi";
import { sendServerError } from "../../utils/errors";
import PublicAgreementSvc from "./public-agreement.service";

const declineBody = Joi.object({
  reason: Joi.string().trim().min(1).max(300).optional(),
});

const counterBody = Joi.object({
  openSpots: Joi.number().integer().min(1).optional(),
  notes: Joi.string().trim().min(1).max(500).optional(),
}).or("openSpots", "notes");

/** The owner's agreement before an event goes public (api#578). */
export default class PublicAgreementCtrl {
  static async mine(req: Request, res: Response) {
    try {
      const data = await PublicAgreementSvc.mine(req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async agree(req: Request, res: Response) {
    try {
      const data = await PublicAgreementSvc.agree(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async decline(req: Request, res: Response) {
    const { error, value } = declineBody.validate(req.body ?? {});
    if (error) return res.status(400).json({ message: error.message });
    try {
      const data = await PublicAgreementSvc.decline(
        req.params.id,
        req.user!.userId,
        value.reason ?? null,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async counter(req: Request, res: Response) {
    const { error, value } = counterBody.validate(req.body ?? {});
    if (error) return res.status(400).json({ message: error.message });
    try {
      const data = await PublicAgreementSvc.counter(
        req.params.id,
        req.user!.userId,
        value,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async forBooking(req: Request, res: Response) {
    try {
      const data = await PublicAgreementSvc.forBooking(
        req.params.bookingId,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async acceptTerms(req: Request, res: Response) {
    try {
      const data = await PublicAgreementSvc.acceptTerms(
        req.params.bookingId,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }
}
