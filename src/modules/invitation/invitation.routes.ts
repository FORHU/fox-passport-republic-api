import express from "express";
import InvitationCtrl from "./invitation.controller";
import { optionalAuth } from "../../middleware/auth.middleware";

const router = express.Router();

// Guest invitations by link (api#569). Public on purpose: the link's token is
// the invitation, and a guest may not have an account yet. Answering signed
// in claims the invitation for that account if none holds it yet.
router.get("/:token", optionalAuth, InvitationCtrl.view);
router.patch("/:token/respond", optionalAuth, InvitationCtrl.respond);

export default router;
