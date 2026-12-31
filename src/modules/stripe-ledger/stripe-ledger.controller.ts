import type { Request, Response } from "express";
import Joi from "joi";
import { sendClientError, sendServerError } from "../../utils/errors";
import StripeLedgerSvc from "./stripe-ledger.service";

const MONTH_MS = 30 * 86_400_000;
const PERIOD = Joi.object<{ from?: Date; to?: Date }>({
  from: Joi.date().iso(),
  to: Joi.date().iso().greater(Joi.ref("from")),
});
const MAX_SHOWN = 200;

export default class StripeLedgerCtrl {
  // GET /admin/stripe-costs?from=&to= (the last 30 days unless given)
  static async costs(req: Request, res: Response) {
    try {
      const { error, value } = PERIOD.validate(req.query);
      if (error) return sendClientError(res, error, 400);
      const to = value.to ?? new Date();
      const from = value.from ?? new Date(to.getTime() - MONTH_MS);
      const costs = await StripeLedgerSvc.costs(from, to);
      return res.status(200).json({ success: true, data: { from, to, costs } });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET /admin/stripe-mismatches
  static async mismatches(_req: Request, res: Response) {
    try {
      const data = await StripeLedgerSvc.mismatches(MAX_SHOWN);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }
}
