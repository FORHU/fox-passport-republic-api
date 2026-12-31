import { sendServerError, sendClientError } from "../../utils/errors";
import { Request, Response } from "express";
import Joi from "joi";
import { PayoutFailureReason, PayoutStatus } from "@prisma/client";
import PayoutSvc from "./payout.service";
import PayoutHoldSvc from "./payout-hold.service";
import PaymentDisputeSvc from "../payment/payment-dispute.service";
import SupplierBalanceSvc from "./supplier-balance.service";
import WalletReversalSvc from "../voice/wallet-reversal.service";

const myPayoutsSchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

const adminListSchema = Joi.object({
  status: Joi.string()
    .valid(...Object.values(PayoutStatus))
    .default(PayoutStatus.failed),
  failureReason: Joi.string().valid(...Object.values(PayoutFailureReason)),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

// api#609: why a hold is placed (required; internal, never shown to the
// payee), and an optional note on release.
const holdSchema = Joi.object({
  reason: Joi.string().trim().min(3).max(500).required(),
});
const releaseSchema = Joi.object({
  note: Joi.string().trim().max(500).allow("").optional(),
});
const holdListSchema = Joi.object({
  active: Joi.boolean().default(true),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

const disputeListSchema = Joi.object({
  status: Joi.string().max(40),
  review: Joi.boolean(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
});

export default class PayoutCtrl {
  // GET /v1/payouts/me
  static async getMyPayouts(req: Request, res: Response) {
    try {
      const providerId = req.user!.userId;
      const { error, value } = myPayoutsSchema.validate(req.query, {
        stripUnknown: true,
      });
      if (error) return sendClientError(res, error, 400, { success: true });
      const { page, limit } = value;

      const result = await PayoutSvc.getPayoutsForProvider(
        providerId,
        page,
        limit,
      );

      return res.status(200).json({
        success: true,
        data: result.payouts,
        pagination: result.pagination,
        totals: result.totals,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET /v1/payouts/me/upcoming
  static async getMyUpcoming(req: Request, res: Response) {
    try {
      const data = await PayoutSvc.getUpcomingForProvider(req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET /v1/admin/payouts?status=failed&failureReason=&page=&limit=
  static async listForAdmin(req: Request, res: Response) {
    try {
      const { error, value } = adminListSchema.validate(req.query);
      if (error) {
        return sendClientError(res, error, 400, { success: true });
      }
      const result = await PayoutSvc.listForAdmin(value);
      return res.status(200).json({
        success: true,
        data: result.payouts,
        pagination: result.pagination,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // POST /v1/admin/payouts/:id/retry
  static async retry(req: Request, res: Response) {
    try {
      const payout = await PayoutSvc.retryPayout(req.params.id, {
        userId: req.user!.userId,
        email: req.user!.email,
      });
      return res.status(200).json({ success: true, data: payout });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // POST /v1/admin/payouts/:id/hold and /v1/admin/users/:id/payout-hold
  static async placeHold(req: Request, res: Response) {
    try {
      const { error, value } = holdSchema.validate(req.body);
      if (error) {
        return sendClientError(res, error, 400, { success: true });
      }
      const actor = { userId: req.user!.userId, email: req.user!.email };
      const hold = req.path.endsWith("/payout-hold")
        ? await PayoutHoldSvc.holdAccount(req.params.id, value.reason, actor)
        : await PayoutHoldSvc.holdPayout(req.params.id, value.reason, actor);
      return res.status(201).json({ success: true, data: hold });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // POST /v1/admin/payouts/:id/hold/release and
  // /v1/admin/users/:id/payout-hold/release
  static async releaseHold(req: Request, res: Response) {
    try {
      const { error, value } = releaseSchema.validate(req.body ?? {});
      if (error) {
        return sendClientError(res, error, 400, { success: true });
      }
      const actor = { userId: req.user!.userId, email: req.user!.email };
      const note = value.note ? value.note : null;
      const result = req.path.endsWith("/payout-hold/release")
        ? await PayoutHoldSvc.releaseAccount(req.params.id, note, actor)
        : await PayoutHoldSvc.releasePayout(req.params.id, note, actor);
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET /v1/admin/payout-holds?active=true&page=&limit=
  static async listHolds(req: Request, res: Response) {
    try {
      const { error, value } = holdListSchema.validate(req.query);
      if (error) {
        return sendClientError(res, error, 400, { success: true });
      }
      const result = await PayoutHoldSvc.list(value);
      return res.status(200).json({
        success: true,
        data: result.holds,
        pagination: result.pagination,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET /v1/admin/payment-disputes?status=&review=&page=&limit=
  static async listPaymentDisputes(req: Request, res: Response) {
    try {
      const { error, value } = disputeListSchema.validate(req.query);
      if (error) {
        return sendClientError(res, error, 400, { success: true });
      }
      const result = await PaymentDisputeSvc.list(value);
      return res.status(200).json({
        success: true,
        data: result.disputes,
        pagination: result.pagination,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET /v1/admin/wallet-losses?page=&limit=
  static async listWalletLosses(req: Request, res: Response) {
    try {
      const { error, value } = myPayoutsSchema.validate(req.query);
      if (error) {
        return sendClientError(res, error, 400, { success: true });
      }
      const { page, limit } = value;
      const { entries, count, total } = await WalletReversalSvc.losses(
        page,
        limit,
      );
      return res.status(200).json({
        success: true,
        data: { entries, total: total.toFixed(2), currency: "PHP" },
        pagination: {
          page,
          limit,
          total: count,
          totalPages: Math.max(1, Math.ceil(count / limit)),
        },
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET /v1/admin/supplier-balances?page=&limit=
  static async listSupplierBalances(req: Request, res: Response) {
    try {
      const { error, value } = myPayoutsSchema.validate(req.query);
      if (error) {
        return sendClientError(res, error, 400, { success: true });
      }
      const { page, limit } = value;
      const { balances, total } = await SupplierBalanceSvc.list(page, limit);
      return res.status(200).json({
        success: true,
        data: balances,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        },
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }
}
