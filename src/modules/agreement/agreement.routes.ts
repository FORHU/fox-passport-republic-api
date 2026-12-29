import express from "express";
import AgreementCtrl from "./agreement.controller";
import { authenticate } from "../../middleware/auth.middleware";

const router = express.Router();

// The signed-in person's own agreements (api#942). AgreementSvc answers 404
// for anyone else's, and for one that hasn't been sent yet.
router.get("/", authenticate, AgreementCtrl.listMine);
router.get("/:id/disputes", authenticate, AgreementCtrl.listMyDisputes);
router.post("/:id/disputes", authenticate, AgreementCtrl.openMyDispute);
router.post(
  "/:id/disputes/:disputeId/evidence",
  authenticate,
  AgreementCtrl.addMyEvidence,
);
router.get("/:id/pdf", authenticate, AgreementCtrl.pdfMine);
router.get("/:id", authenticate, AgreementCtrl.getMine);
router.post("/:id/accept", authenticate, AgreementCtrl.accept);
router.post("/:id/decline", authenticate, AgreementCtrl.decline);

export default router;
