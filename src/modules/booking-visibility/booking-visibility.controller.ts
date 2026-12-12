import { Request, Response } from "express";
import Joi from "joi";
import { sendServerError, sendClientError } from "../../utils/errors";
import BookingVisibilitySvc from "./booking-visibility.service";

const schema = Joi.alternatives().conditional(
  Joi.object({ visibility: Joi.valid("public").required() }).unknown(),
  {
    then: Joi.object({
      visibility: Joi.string().valid("public").required(),
      name: Joi.string().trim().min(3).max(100).required(),
      description: Joi.string().trim().min(1).max(1000).required(),
      openSpots: Joi.number().integer().min(1).required(),
    }),
    otherwise: Joi.object({
      visibility: Joi.string().valid("private", "public").required(),
    }),
  },
);

export default class BookingVisibilityCtrl {
  static async get(req: Request, res: Response) {
    try {
      const data = await BookingVisibilitySvc.get(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async set(req: Request, res: Response) {
    const { error, value } = schema.validate(req.body);
    if (error) return sendClientError(res, error, 400);
    try {
      const { visibility, ...listing } = value;
      const data = await BookingVisibilitySvc.set(
        req.params.id,
        req.user!.userId,
        visibility === "public" ? listing : null,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }
}
