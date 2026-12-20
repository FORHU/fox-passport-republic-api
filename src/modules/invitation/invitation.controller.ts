import { Request, Response } from "express";
import Joi from "joi";
import InvitationSvc, { InvitationClosedError } from "./invitation.service";
import InvitationClaimSvc from "./invitation-claim.service";
import { sendFailure, sendClientError } from "../../utils/errors";

const answerSchema = Joi.object({
  status: Joi.string().valid("accepted", "declined").required(),
});

const decisionSchema = Joi.object({
  decision: Joi.string().valid("approved", "declined").required(),
});

/**
 * A read's failure: a started event's refusal also says who runs the door, and
 * where a private Place is to a guest who may know.
 */
function sendReadFailure(res: Response, e: unknown) {
  if (e instanceof InvitationClosedError) {
    return res.status(e.status).json({
      success: true,
      message: e.message,
      code: e.code,
      doorTeam: e.doorTeam,
      ...e.where,
    });
  }
  return sendFailure(res, e, 400, { success: true });
}

export default class InvitationCtrl {
  /** GET /v1/invitations/:token — public; the link is the invitation. */
  static async view(req: Request, res: Response) {
    try {
      const data = await InvitationSvc.view(req.params.token, req.user?.userId);
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendReadFailure(res, e);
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
      return sendReadFailure(res, e);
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

  /** GET /v1/bookings/:bookingId/invitation-claims — the booker only. */
  static async listClaims(req: Request, res: Response) {
    try {
      const data = await InvitationClaimSvc.listForBooker(
        req.params.bookingId,
        req.user!.userId,
      );
      return res.status(200).json({ success: true, data });
    } catch (e: unknown) {
      return sendFailure(res, e, 400, { success: true });
    }
  }

  /** PATCH /v1/bookings/invitation-claims/:claimId — the booker only. */
  static async decideClaim(req: Request, res: Response) {
    try {
      const { error, value } = decisionSchema.validate(req.body);
      if (error) return sendClientError(res, error, 400);
      const data = await InvitationClaimSvc.decide(
        req.params.claimId,
        value.decision,
        req.user!,
      );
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
