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

/**
 * A record's id, whatever made it. Accounts made by sign-up have Better Auth
 * ids, not UUIDs, and seeded records can have their own (api#618); an id that
 * names nothing is answered "not found" by the service.
 */
const recordId = Joi.string().trim().min(1).max(100);

const submitSchema = Joi.object({
  foxerId: recordId.required(),
  kind: Joi.string().valid("package", "venue", "own_idea").required(),
  templateId: recordId,
  venueId: recordId,
  placeId: recordId,
  startAt: Joi.date().iso().required(),
  endAt: Joi.date().iso(),
  guestCount: Joi.number().integer().min(1).max(10000).required(),
  note: Joi.string().trim().max(2000).allow(""),
});

const respondSchema = Joi.object({
  accept: Joi.boolean().required(),
  reason: Joi.string().trim().max(500).allow(""),
});

/** A quotation (api#526): the Foxer's own services and gear, priced. */
const quoteSchema = Joi.object({
  lines: Joi.array()
    .items(
      Joi.object({
        kind: Joi.string().valid("service", "asset").required(),
        listingId: recordId.required(),
        quantity: Joi.number().integer().min(1).max(1000),
        price: Joi.number().min(0).max(10_000_000).precision(2).required(),
      }),
    )
    .max(50)
    .required(),
  note: Joi.string().trim().max(2000).allow(""),
});

const declineQuoteSchema = Joi.object({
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

  /** The Foxer sends a quotation (api#526). */
  static async sendQuote(req: Request, res: Response) {
    const { error, value } = quoteSchema.validate(req.body, VALIDATE_ALL);
    if (error)
      return res.status(400).json({ success: false, message: error.message });
    try {
      const data = await MatchRequestSvc.sendQuote(
        req.params.id,
        req.user!.userId,
        value,
      );
      return res.status(201).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }

  /** The Citizen accepts the quotation. */
  static async acceptQuote(req: Request, res: Response) {
    try {
      const data = await MatchRequestSvc.acceptQuote(
        req.params.id,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }

  /** The Citizen declines the quotation, with an optional reason. */
  static async declineQuote(req: Request, res: Response) {
    const { error, value } = declineQuoteSchema.validate(
      req.body ?? {},
      VALIDATE_ALL,
    );
    if (error)
      return res.status(400).json({ success: false, message: error.message });
    try {
      const data = await MatchRequestSvc.declineQuote(
        req.params.id,
        req.user!.userId,
        value.reason,
      );
      return res.status(200).json({ success: true, data });
    } catch (e) {
      return fail(res, e);
    }
  }
}
