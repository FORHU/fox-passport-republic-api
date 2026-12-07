import { Request, Response } from "express";
import Joi from "joi";
import { sendServerError } from "../../utils/errors";
import PublicEventSvc, { MAX_PAGE_SIZE } from "./public-event.service";

const answerBody = Joi.object({ stay: Joi.boolean().required() });

const listQuery = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(MAX_PAGE_SIZE).default(20),
  // Search and filters (api#601). `to` is a day: events that day count.
  q: Joi.string().trim().min(1).max(100).optional(),
  city: Joi.string().trim().min(1).max(100).optional(),
  from: Joi.date().iso().optional(),
  to: Joi.date().iso().min(Joi.ref("from")).optional(),
});

const DAY = 24 * 60 * 60 * 1000;

/** Free public events citizens can find and join (api#566). */
export default class PublicEventCtrl {
  static async list(req: Request, res: Response) {
    const { error, value } = listQuery.validate(req.query);
    if (error) return res.status(400).json({ message: error.message });
    try {
      const { items, page, limit, total } = await PublicEventSvc.list(
        value.page,
        value.limit,
        req.user!.userId,
        {
          q: value.q,
          city: value.city,
          from: value.from,
          to: value.to ? new Date(value.to.getTime() + DAY) : undefined,
        },
      );
      return res.status(200).json({
        success: true,
        data: items,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
        },
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async get(req: Request, res: Response) {
    try {
      const data = await PublicEventSvc.get(req.params.id, req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async join(req: Request, res: Response) {
    try {
      const data = await PublicEventSvc.join(req.params.id, req.user!.userId);
      return res.status(201).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /** Still going after the event turned private, or not (api#577). */
  static async answer(req: Request, res: Response) {
    const { error, value } = answerBody.validate(req.body);
    if (error) return res.status(400).json({ message: error.message });
    try {
      const data = await PublicEventSvc.answer(
        req.params.id,
        req.user!.userId,
        value.stay,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async leave(req: Request, res: Response) {
    try {
      await PublicEventSvc.leave(req.params.id, req.user!.userId);
      return res
        .status(200)
        .json({ success: true, message: "You left the event" });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }
}
