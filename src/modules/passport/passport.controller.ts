import { sendServerError } from "../../utils/errors";
import { Request, Response } from "express";
import PassportSvc from "./passport.service";
import { can } from "../../types/permissions";

export default class PassportCtrl {
  static async getMyPassport(req: Request, res: Response) {
    try {
      const passport = await PassportSvc.getOrCreate(req.user!.userId);
      return res
        .status(200)
        .json({ success: true, data: PassportSvc.withoutXp(passport) });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async getPassportByUserId(req: Request, res: Response) {
    try {
      const passport = await PassportSvc.getByUserId(req.params.userId);
      if (!passport)
        return res
          .status(404)
          .json({ success: false, message: "Passport not found" });
      // DEC-002: Token balances are private to the owner (and admins).
      const viewer = req.user;
      const canSeeBalance =
        viewer?.userId === req.params.userId ||
        (!!viewer && can(viewer, "users:read"));
      const data = PassportSvc.withoutXp(passport);
      if (!canSeeBalance) {
        const {
          coins: _c,
          purchasedCoins: _p,
          ...rest
        } = data as typeof data & {
          coins?: unknown;
          purchasedCoins?: unknown;
        };
        return res.status(200).json({ success: true, data: rest });
      }
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async getAllBadges(req: Request, res: Response) {
    try {
      const badges = await PassportSvc.getAllBadges();
      return res.status(200).json({ success: true, data: badges });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // host_support perk: returns priority support contact — 403 without perk
  static async getPrioritySupportContact(req: Request, res: Response) {
    try {
      const userId = req.user?.userId as string;
      const hasHostSupport = await PassportSvc.hasPerk(userId, "host_support");
      if (!hasHostSupport) {
        return res.status(403).json({
          success: false,
          message: "Host Support perk required — unlock at Event Foxer Level 1",
        });
      }
      return res.status(200).json({
        success: true,
        data: {
          email: "priority@foxpassport.com",
          whatsapp: "+63-900-FOX-HOST",
          responseTime: "Within 1 hour, 24/7",
          note: "Exclusive to Event Foxers with Host Support perk",
        },
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // founding_citizen perk: returns OG badge info for a user — for profile display
  static async getMyBadges(req: Request, res: Response) {
    try {
      const userId = req.user?.userId as string;
      const perks = await PassportSvc.getPerks(userId);
      return res.status(200).json({
        success: true,
        data: {
          isFoundingCitizen: perks.includes("founding_citizen"),
          perks,
        },
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }
}
