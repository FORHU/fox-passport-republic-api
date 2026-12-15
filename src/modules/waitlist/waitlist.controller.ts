import {
  sendClientError,
  sendFailure,
  sendServerError,
} from "../../utils/errors";
import { Request, Response } from "express";
import Joi from "joi";
import WaitlistSvc from "./waitlist.service";
import { announceToUser } from "../../infrastructure/socket/invalidate";

export default class WaitlistCtrl {
  // GET /waitlist/me
  static async getMine(req: Request, res: Response) {
    try {
      const result = await WaitlistSvc.getActiveEntriesForUser(
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // POST /waitlist
  static async join(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        templateId: Joi.string().required(),
      });

      const { error, value } = schema.validate(req.body);
      if (error) return sendClientError(res, error, 400, { success: true });

      const result = await WaitlistSvc.joinWaitlist(
        value.templateId,
        req.user!.userId,
      );
      announceToUser(req.user!.userId, "waitlist");
      return res.status(201).json({ success: true, data: result });
    } catch (e: unknown) {
      const err = e as Error;
      return sendFailure(res, err, 400, { success: true });
    }
  }

  // DELETE /waitlist/:id
  static async leave(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        id: Joi.string().required(),
      });

      const { error, value } = schema.validate(req.params);
      if (error) return sendClientError(res, error, 400, { success: true });

      await WaitlistSvc.leaveWaitlist(value.id, req.user!.userId);
      announceToUser(req.user!.userId, "waitlist");
      return res
        .status(200)
        .json({ success: true, message: "Removed from waitlist" });
    } catch (e: unknown) {
      const err = e as Error;
      return sendFailure(res, err, 400, { success: true });
    }
  }

  // GET /waitlist?templateId=X
  static async getStatus(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        templateId: Joi.string().required(),
      });

      const { error, value } = schema.validate(req.query);
      if (error) return sendClientError(res, error, 400, { success: true });

      const result = await WaitlistSvc.getWaitlistStatus(
        value.templateId,
        req.user?.userId,
      );
      return res.status(200).json({ success: true, data: result });
    } catch (e: unknown) {
      const err = e as Error;
      return sendClientError(res, err, 400, { success: true });
    }
  }
}
