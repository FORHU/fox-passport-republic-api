import { Request, Response } from "express";
import Joi from "joi";
import MatchRequestSvc from "./match-request.service";
import { AppError, sendAppError } from "../../utils/errors";
import { VALIDATE_ALL } from "../../utils/validation";

/** Sends a service error as its status, anything else as a 500. */
function fail(res: Response, e: unknown) {
  if (e instanceof AppError) return sendAppError(res, e);
  console.error(e);
  return res
    .status(500)
    .json({ success: false, message: "Something went wrong" });
}

const submitSchema = Joi.object({
  foxerId: Joi.string().uuid().required(),
  kind: Joi.string().valid("package", "venue", "own_idea").required(),
  templateId: Joi.string().uuid(),
  venueId: Joi.string().uuid(),
  placeId: Joi.string().uuid(),
  startAt: Joi.date().iso().required(),
  endAt: Joi.date().iso(),
  guestCount: Joi.number().integer().min(1).max(10000).required(),
  note: Joi.string().trim().max(2000).allow(""),
});

const respondSchema = Joi.object({
  accept: Joi.boolean().required(),
  reason: Joi.string().trim().max(500).allow(""),
});

/**
 * Match requests (api#525): `/v1/match-requests`. The new flow, apart from
 * the legacy `/v1/matches`. Who may do what is checked in the service.
 */
export default class MatchRequestCtrl {
  static async submit(req: Request, res: Response) {
    const { error, value } = submitSchema.validate(req.body, VALIDATE_ALL);
    if (error)
      return res.status(400).json({ success: false, message: error.message });
    try {
      const data = await MatchRequestSvc.submit(req.user!.userId, value);
      return res.status(201).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }

  static async listMine(req: Request, res: Response) {
    try {
      const data = await MatchRequestSvc.listMine(req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }

  static async listInbox(req: Request, res: Response) {
    try {
      const data = await MatchRequestSvc.listInbox(req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }

  static async get(req: Request, res: Response) {
    try {
      const data = await MatchRequestSvc.get(req.params.id, req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }

  static async mayorRespond(req: Request, res: Response) {
    const { error, value } = respondSchema.validate(req.body, VALIDATE_ALL);
    if (error)
      return res.status(400).json({ success: false, message: error.message });
    try {
      const data = await MatchRequestSvc.mayorRespond(
        req.params.id,
        req.user!.userId,
        value.accept,
        value.reason || undefined,
      );
      return res.status(200).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }

  static async foxerRespond(req: Request, res: Response) {
    const { error, value } = respondSchema.validate(req.body, VALIDATE_ALL);
    if (error)
      return res.status(400).json({ success: false, message: error.message });
    try {
      const data = await MatchRequestSvc.foxerRespond(
        req.params.id,
        req.user!.userId,
        value.accept,
        value.reason || undefined,
      );
      return res.status(200).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }

  static async cancel(req: Request, res: Response) {
    try {
      const data = await MatchRequestSvc.cancel(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }

  static async pay(req: Request, res: Response) {
    try {
      const data = await MatchRequestSvc.pay(req.params.id, req.user!.userId);
      return res.status(201).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }
}
