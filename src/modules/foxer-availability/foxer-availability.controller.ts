import { Request, Response } from "express";
import Joi from "joi";
import { sendServerError } from "../../utils/errors";
import FoxerAvailabilitySvc from "./foxer-availability.service";

/** A calendar day, `YYYY-MM-DD`. */
const dayJoi = () =>
  Joi.string()
    .pattern(/^\d{4}-\d{2}-\d{2}$/)
    .message("Dates must look like 2026-12-31");

export default class FoxerAvailabilityCtrl {
  // GET /availability/me
  static async listMine(req: Request, res: Response) {
    try {
      const data = await FoxerAvailabilitySvc.listMine(req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // POST /availability/me { startDate, endDate, reason? }
  static async block(req: Request, res: Response) {
    const schema = Joi.object({
      startDate: dayJoi().required(),
      endDate: dayJoi().required(),
      reason: Joi.string().trim().max(200).allow("", null).optional(),
    });
    const { error, value } = schema.validate(req.body, { stripUnknown: true });
    if (error)
      return res.status(400).json({ success: false, message: error.message });

    try {
      const data = await FoxerAvailabilitySvc.block(req.user!.userId, value);
      return res.status(201).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // DELETE /availability/me/:id
  static async unblock(req: Request, res: Response) {
    try {
      await FoxerAvailabilitySvc.unblock(req.user!.userId, req.params.id);
      return res.status(200).json({ success: true });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET /availability/foxers/:id?from=&to=   (public)
  static async unavailableDates(req: Request, res: Response) {
    const schema = Joi.object({
      from: dayJoi().optional(),
      to: dayJoi().optional(),
    });
    const { error, value } = schema.validate(req.query, { stripUnknown: true });
    if (error)
      return res.status(400).json({ success: false, message: error.message });

    try {
      const data = await FoxerAvailabilitySvc.unavailableDates(
        req.params.id,
        value.from,
        value.to,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }
}
