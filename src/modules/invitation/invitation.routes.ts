import express from "express";
import InvitationCtrl from "./invitation.controller";
import { optionalAuth } from "../../middleware/auth.middleware";
import { privateNoStore } from "../../middleware/no-store.middleware";
import { invitationAnswerRateLimit } from "../../middleware/rate-limit.middleware";

const router = express.Router();
router.use(privateNoStore);

// Guest invitations by link (api#569). Public on purpose: the link's token is
// the invitation, and a guest may not have an account yet. Answering signed
// in with the invited email claims it; another account asks the booker (api#840).
router.get("/:token", optionalAuth, InvitationCtrl.view);
router.get("/:token/letter", optionalAuth, InvitationCtrl.letter);
router.patch(
  "/:token/respond",
  optionalAuth,
  invitationAnswerRateLimit,
  InvitationCtrl.respond,
);

export default router;
