import { Request, Response } from "express";
import Joi from "joi";
import { sendServerError } from "../../utils/errors";
import { VALIDATE_ALL, sendValidationError } from "../../utils/validation";
import FeePolicySvc from "./fee-policy.service";

const actorOf = (req: Request) => ({
  userId: req.user!.userId,
  email: req.user!.email,
});

/** In percent, at most 2 decimals; more is refused, never rounded. */
const percent = Joi.number().min(0).max(100).precision(2);
const rate = percent.allow(null);
const DRAFT = Joi.object({
  percentage: percent.required(),
  overridesEnabled: Joi.boolean().default(false),
  overrides: Joi.object({
    event: rate,
    venue: rate,
    asset: rate,
    service: rate,
  }).default({}),
  // Trimmed by the service: with no conversion, `trim()` would refuse a space.
  note: Joi.string().max(500).allow(null, ""),
}).prefs({ convert: false });

const approvalReference = Joi.string().trim().min(3).max(500).required();
const ACTIVATE = Joi.object({
  id: Joi.string().uuid().required(),
  reviewedAt: Joi.date().iso().required(),
  approvalReference,
});
const LEGACY = Joi.object({
  approvalReference,
  note: Joi.string().trim().max(500).allow(null, ""),
});

export default class FeePolicyCtrl {
  private static async run(
    res: Response,
    schema: Joi.ObjectSchema | null,
    body: unknown,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    work: (value: any) => Promise<unknown>,
  ) {
    try {
      const { error, value } = schema
        ? schema.validate(body ?? {}, VALIDATE_ALL)
        : { error: undefined, value: undefined };
      if (error) return sendValidationError(res, error);
      const data = (await work(value)) ?? null;
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /** GET /policy */
  static overview(_req: Request, res: Response) {
    return FeePolicyCtrl.run(res, null, null, () => FeePolicySvc.overview());
  }

  /** PUT /policy/draft `{ percentage, overridesEnabled?, overrides?, note? }` */
  static saveDraft(req: Request, res: Response) {
    return FeePolicyCtrl.run(res, DRAFT, req.body, (v) =>
      FeePolicySvc.saveDraft(v, actorOf(req)),
    );
  }

  /** DELETE /policy/draft */
  static discardDraft(req: Request, res: Response) {
    return FeePolicyCtrl.run(res, null, null, () =>
      FeePolicySvc.discardDraft(actorOf(req)),
    );
  }

  /** POST /policy/draft/activate `{ id, reviewedAt, approvalReference }` */
  static activate(req: Request, res: Response) {
    return FeePolicyCtrl.run(res, ACTIVATE, req.body, (v) =>
      FeePolicySvc.activate(v, actorOf(req)),
    );
  }

  /** POST /policy/legacy `{ approvalReference, note? }` */
  static returnToLegacy(req: Request, res: Response) {
    return FeePolicyCtrl.run(res, LEGACY, req.body, (v) =>
      FeePolicySvc.returnToLegacy(v, actorOf(req)),
    );
  }
}
