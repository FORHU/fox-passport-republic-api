import { NextFunction, Request, Response } from "express";
import Joi from "joi";
import { FundingNeed } from "@prisma/client";
import FundingRequestSvc from "./funding-request.service";
import { AuthenticatedUser } from "../../types/auth";
import { unauthorized } from "../../utils/errors";
import { sendValidationError, VALIDATE_ALL } from "../../utils/validation";

const createSchema = Joi.object({
  // Any id: seeded events have readable ids; a missing one is a 404.
  eventId: Joi.string().trim().max(120).required().messages({
    "any.required": "Choose one of your Events.",
    "string.empty": "Choose one of your Events.",
  }),
  purpose: Joi.string().trim().min(10).max(2000).required().messages({
    "any.required": "Say what the help is for, in at least 10 characters.",
    "string.empty": "Say what the help is for, in at least 10 characters.",
    "string.min": "Say what the help is for, in at least 10 characters.",
    "string.max": "Keep it under 2,000 characters.",
  }),
  needs: Joi.string()
    .valid(...Object.values(FundingNeed))
    .required()
    .messages({
      "any.required": "Choose funds, services or both.",
      "any.only": "Choose funds, services or both.",
    }),
  // Decimal(12,2).
  amountNeeded: Joi.number()
    .positive()
    .max(9_999_999_999.99)
    .precision(2)
    .messages({
      "number.base": "Enter the amount as a number.",
      "number.positive": "Enter how much money you need.",
      "number.max": "The amount can't be more than 9,999,999,999.99.",
    }),
  servicesNeeded: Joi.array()
    .items(Joi.string().trim().max(80))
    .max(20)
    .messages({ "array.max": "Choose up to 20 services." }),
});

const listSchema = Joi.object({
  page: Joi.number().integer().min(1),
  limit: Joi.number().integer().min(1).max(50),
});

const userOf = (req: Request) => {
  const user = req.user as AuthenticatedUser | undefined;
  if (!user?.userId) throw unauthorized();
  return user;
};

export default class FundingRequestCtrl {
  // POST /v1/funding-requests
  static async create(req: Request, res: Response, next: NextFunction) {
    const { error, value } = createSchema.validate(req.body, VALIDATE_ALL);
    if (error) return sendValidationError(res, error, { success: true });
    try {
      const data = await FundingRequestSvc.create(userOf(req).userId, value);
      return res.status(201).json({ success: true, data });
    } catch (e) {
      next(e);
    }
  }

  // GET /v1/funding-requests/open
  static async listOpen(req: Request, res: Response, next: NextFunction) {
    const { error, value } = listSchema.validate(req.query, VALIDATE_ALL);
    if (error) return sendValidationError(res, error, { success: true });
    try {
      const data = await FundingRequestSvc.listOpen(value);
      return res.status(200).json({ success: true, data });
    } catch (e) {
      next(e);
    }
  }

  // GET /v1/funding-requests/mine
  static async listMine(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await FundingRequestSvc.listMine(userOf(req).userId);
      return res.status(200).json({ success: true, data });
    } catch (e) {
      next(e);
    }
  }

  // GET /v1/funding-requests/:id
  static async get(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await FundingRequestSvc.get(req.params.id, userOf(req));
      return res.status(200).json({ success: true, data });
    } catch (e) {
      next(e);
    }
  }

  // PATCH /v1/funding-requests/:id/close
  static async close(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await FundingRequestSvc.close(
        req.params.id,
        userOf(req).userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e) {
      next(e);
    }
  }
}
