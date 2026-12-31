import { Request, Response } from "express";
import Joi from "joi";
import { sendServerError } from "../../utils/errors";
import { VALIDATE_ALL, sendValidationError } from "../../utils/validation";
import PlatformFeeConfigSvc, {
  KNOWN_TRANSACTION_TYPES,
  ALL_RULE_CATEGORIES,
  FEE_SETTING_KEYS,
} from "./platform-fee-config.service";

const actorOf = (req: Request) => ({
  userId: req.user!.userId,
  email: req.user!.email,
});

const CREATE_BODY_SCHEMA = Joi.object({
  name: Joi.string().trim().required(),
  transactionType: Joi.string()
    .valid(...KNOWN_TRANSACTION_TYPES)
    .allow(null)
    .optional(),
  category: Joi.string()
    .valid(...ALL_RULE_CATEGORIES)
    .allow(null)
    .optional(),
  subcategory: Joi.string().trim().allow(null, "").optional(),
  percentage: Joi.number().min(0).max(100).allow(null).optional(),
  fixedAmount: Joi.number().min(0).allow(null).optional(),
  currency: Joi.string().trim().uppercase().length(3).optional(),
  priority: Joi.number().integer().optional(),
  effectiveFrom: Joi.date().optional(),
  effectiveUntil: Joi.date().allow(null).optional(),
})
  .or("percentage", "fixedAmount")
  .messages({
    "object.missing": "At least one of percentage or fixedAmount is required",
  });

const UPDATE_BODY_SCHEMA = Joi.object({
  name: Joi.string().trim().optional(),
  transactionType: Joi.string()
    .valid(...KNOWN_TRANSACTION_TYPES)
    .allow(null)
    .optional(),
  category: Joi.string()
    .valid(...ALL_RULE_CATEGORIES)
    .allow(null)
    .optional(),
  subcategory: Joi.string().trim().allow(null, "").optional(),
  percentage: Joi.number().min(0).max(100).allow(null).optional(),
  fixedAmount: Joi.number().min(0).allow(null).optional(),
  currency: Joi.string().trim().uppercase().length(3).optional(),
  priority: Joi.number().integer().optional(),
  active: Joi.boolean().optional(),
  effectiveFrom: Joi.date().optional(),
  effectiveUntil: Joi.date().allow(null).optional(),
}).min(1);

export default class PlatformFeeConfigCtrl {
  static async getAll(req: Request, res: Response) {
    try {
      const includeInactive = req.query.includeInactive === "true";
      const rules = await PlatformFeeConfigSvc.getAll(includeInactive);
      return res.status(200).json({ success: true, data: rules });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async getById(req: Request, res: Response) {
    try {
      const schema = Joi.object({ id: Joi.string().uuid().required() });
      const { error, value } = schema.validate(req.params, VALIDATE_ALL);
      if (error) return sendValidationError(res, error);

      const rule = await PlatformFeeConfigSvc.getById(value.id);
      return res.status(200).json({ success: true, data: rule });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async history(req: Request, res: Response) {
    try {
      const schema = Joi.object({ id: Joi.string().uuid().required() });
      const { error, value } = schema.validate(req.params, VALIDATE_ALL);
      if (error) return sendValidationError(res, error);

      const entries = await PlatformFeeConfigSvc.history(value.id);
      return res.status(200).json({ success: true, data: entries });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /** GET /settings: each fee's rate now. */
  static async settings(_req: Request, res: Response) {
    try {
      const data = await PlatformFeeConfigSvc.settings();
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /** PUT /settings/:key `{ percentage }`: 0 to 100, at most 2 decimals. */
  static async setSetting(req: Request, res: Response) {
    try {
      const { error, value } = Joi.object({
        key: Joi.string()
          .valid(...FEE_SETTING_KEYS)
          .required(),
        percentage: Joi.number().min(0).max(100).precision(2).required(),
      })
        .prefs({ convert: false })
        .validate(
          { key: req.params.key, percentage: req.body?.percentage },
          VALIDATE_ALL,
        );
      if (error) return sendValidationError(res, error);
      const data = await PlatformFeeConfigSvc.setSetting(
        value.key,
        value.percentage,
        actorOf(req),
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async preview(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        transactionType: Joi.string()
          .valid(...KNOWN_TRANSACTION_TYPES)
          .required(),
        category: Joi.string().optional(),
        subcategory: Joi.string().optional(),
      });
      const { error, value } = schema.validate(req.query, VALIDATE_ALL);
      if (error) return sendValidationError(res, error);

      const rule = await PlatformFeeConfigSvc.preview(value);
      return res.status(200).json({ success: true, data: rule });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async create(req: Request, res: Response) {
    try {
      const { error, value } = CREATE_BODY_SCHEMA.validate(
        req.body,
        VALIDATE_ALL,
      );
      if (error) return sendValidationError(res, error);

      const rule = await PlatformFeeConfigSvc.create(value, actorOf(req));
      return res.status(201).json({ success: true, data: rule });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async update(req: Request, res: Response) {
    try {
      const paramsSchema = Joi.object({ id: Joi.string().uuid().required() });
      const { error: paramsError, value: params } = paramsSchema.validate(
        req.params,
        VALIDATE_ALL,
      );
      if (paramsError) return sendValidationError(res, paramsError);

      const { error, value } = UPDATE_BODY_SCHEMA.validate(
        req.body,
        VALIDATE_ALL,
      );
      if (error) return sendValidationError(res, error);

      const rule = await PlatformFeeConfigSvc.update(
        params.id,
        value,
        actorOf(req),
      );
      return res.status(200).json({ success: true, data: rule });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async remove(req: Request, res: Response) {
    try {
      const schema = Joi.object({ id: Joi.string().uuid().required() });
      const { error, value } = schema.validate(req.params, VALIDATE_ALL);
      if (error) return sendValidationError(res, error);

      await PlatformFeeConfigSvc.remove(value.id, actorOf(req));
      return res
        .status(200)
        .json({ success: true, message: "Fee rule deactivated" });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }
}
