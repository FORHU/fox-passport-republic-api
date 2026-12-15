import { Request, Response } from "express";
import Joi from "joi";
import InvitationSvc from "./invitation.service";
import { sendFailure, sendClientError } from "../../utils/errors";

const answerSchema = Joi.object({
  status: Joi.string().valid("accepted", "declined").required(),
});

export default class InvitationCtrl {
  /** GET /v1/invitations/:token — public; the link is the invitation. */
  static async view(req: Request, res: Response) {
    try {
      const data = await InvitationSvc.view(req.params.token);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  /** PATCH /v1/invitations/:token/respond — public, signed in or not. */
  static async respond(req: Request, res: Response) {
    try {
      const { error, value } = answerSchema.validate(req.body);
      if (error) return sendClientError(res, error, 400);
      const data = await InvitationSvc.respondByToken(
        req.params.token,
        value.status,
        req.user?.userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  /** GET /v1/bookings/attendees/:id/invitation — the invited guest, signed in. */
  static async viewAsAccount(req: Request, res: Response) {
    try {
      const data = await InvitationSvc.viewAsAccount(
        req.params.id,
        req.user?.userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  /** POST /v1/bookings/attendees/:id/invitation/resend — the booker only. */
  static async resend(req: Request, res: Response) {
    try {
      const data = await InvitationSvc.resend(req.params.id, req.user!.userId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  private static sendPdf(
    res: Response,
    letter: { pdf: Buffer; filename: string },
  ) {
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${letter.filename}"`,
    );
    res.setHeader("Cache-Control", "private, no-store");
    return res.status(200).send(letter.pdf);
  }

  /** GET /v1/invitations/:token/letter — public; the link is the invitation. */
  static async letter(req: Request, res: Response) {
    try {
      return InvitationCtrl.sendPdf(
        res,
        await InvitationSvc.letterByToken(req.params.token),
      );
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  /** GET /v1/bookings/attendees/:id/invitation/letter — the guest or booker. */
  static async letterAsAccount(req: Request, res: Response) {
    try {
      return InvitationCtrl.sendPdf(
        res,
        await InvitationSvc.letterAsAccount(req.params.id, req.user?.userId),
      );
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }
}
