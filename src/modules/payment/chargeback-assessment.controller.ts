import type { Request, Response } from "express";
import { ChargebackResponsibility } from "@prisma/client";
import Joi from "joi";
import {
  AppError,
  sendClientError,
  sendFailure,
  sendServerError,
} from "../../utils/errors";
import ChargebackAssessmentSvc, {
  type Assessment,
} from "./chargeback-assessment.service";

const text = Joi.string().trim().min(10).max(4000).required();
const forProvider = (then: Joi.Schema) =>
  Joi.when("responsible", {
    is: ChargebackResponsibility.provider,
    then,
    otherwise: Joi.forbidden(),
  });
const ASSESSMENT = Joi.object<Assessment>({
  responsible: Joi.string()
    .valid(...Object.values(ChargebackResponsibility))
    .required(),
  providerId: forProvider(Joi.string().uuid().required()),
  agreementId: forProvider(Joi.string().uuid()),
  reason: text,
  evidence: text,
});

const fail = (res: Response, e: unknown) =>
  e instanceof AppError
    ? sendFailure(res, e, e.status)
    : sendServerError(res, e, { success: true });

export default class ChargebackAssessmentCtrl {
  // GET /admin/payment-disputes/:id/assessments
  static async list(req: Request, res: Response) {
    try {
      const data = await ChargebackAssessmentSvc.list(req.params.id);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return fail(res, e);
    }
  }

  // POST /admin/payment-disputes/:id/assessments
  static async assess(req: Request, res: Response) {
    try {
      const { error, value } = ASSESSMENT.validate(req.body ?? {});
      if (error) return sendClientError(res, error, 400);
      const data = await ChargebackAssessmentSvc.assess(req.params.id, value, {
        userId: req.user!.userId,
        email: req.user!.email,
      });
      return res.status(201).json({ success: true, data });
    } catch (e: unknown) {
      return fail(res, e);
    }
  }
}
