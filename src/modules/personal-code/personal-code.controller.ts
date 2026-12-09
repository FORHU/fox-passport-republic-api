import { Request, Response } from "express";
import PersonalCodeSvc from "./personal-code.service";
import { sendFailure } from "../../utils/errors";

export default class PersonalCodeCtrl {
  /** GET /v1/personal-code/me — the citizen's own code and QR link. */
  static async mine(req: Request, res: Response) {
    try {
      const data = await PersonalCodeSvc.mine(req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  /** POST /v1/personal-code/me/replace — a new code; the old one stops at once. */
  static async replace(req: Request, res: Response) {
    try {
      const data = await PersonalCodeSvc.replace(req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  /** GET /v1/personal-code/:code — public; name and photo only. */
  static async publicProfile(req: Request, res: Response) {
    try {
      const data = await PersonalCodeSvc.publicProfile(
        req.params.code,
        req.user?.userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }
}
