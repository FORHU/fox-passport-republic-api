import express from "express";
import PublicAgreementCtrl from "./public-agreement.controller";
import { authenticate } from "../../middleware/auth.middleware";

const router = express.Router();

// The owner's agreement before an event goes public (api#578). Each route
// acts only on the caller's own request (the venue owner or Event Foxer asked)
// or their own booking; PublicAgreementSvc answers "not found" to anyone else
// and while PUBLIC_EVENTS is off. On validate-rbac-guards' allow-list.
router.get("/", authenticate, PublicAgreementCtrl.mine);
router.get("/booking/:bookingId", authenticate, PublicAgreementCtrl.forBooking);
router.post(
  "/booking/:bookingId/accept",
  authenticate,
  PublicAgreementCtrl.acceptTerms,
);
router.post("/:id/agree", authenticate, PublicAgreementCtrl.agree);
router.post("/:id/decline", authenticate, PublicAgreementCtrl.decline);
router.post("/:id/counter", authenticate, PublicAgreementCtrl.counter);

export default router;
