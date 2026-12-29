import express from "express";
import AgreementCtrl from "./agreement.controller";
import {
  authenticate,
  requirePermission,
  requirePermissionAny,
} from "../../middleware/auth.middleware";

const router = express.Router();

// Each route names its guard in full so tools/validate-rbac-guards.mjs can see it.

router.get(
  "/disputes",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.listDisputes,
);
router.get(
  "/disputes/:id",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.getDispute,
);
router.post(
  "/disputes/:id/evidence",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.addCompanyEvidence,
);
router.post(
  "/disputes/:id/adjustments",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.addAdjustment,
);
router.post(
  "/disputes/:id/resolve",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.resolveDispute,
);
router.post(
  "/disputes/:id/dismiss",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.dismissDispute,
);

// --- Template versions (before /:id) ---------------------------------------
router.get(
  "/template-versions",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.listVersions,
);
router.post(
  "/template-versions",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.createVersion,
);
router.patch(
  "/template-versions/:id",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.updateVersion,
);
router.post(
  "/template-versions/:id/publish",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.publishVersion,
);

// --- Agreements ------------------------------------------------------------
// Whoever countersigns has to be able to read what they sign.
router.get(
  "/",
  authenticate,
  requirePermissionAny(["agreements:manage", "agreements:countersign"]),
  AgreementCtrl.list,
);
router.get(
  "/:id/pdf",
  authenticate,
  requirePermissionAny(["agreements:manage", "agreements:countersign"]),
  AgreementCtrl.pdf,
);
router.get(
  "/:id",
  authenticate,
  requirePermissionAny(["agreements:manage", "agreements:countersign"]),
  AgreementCtrl.get,
);
router.post(
  "/",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.prepare,
);
router.post(
  "/:id/send",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.send,
);
router.post(
  "/:id/withdraw",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.withdraw,
);
router.post(
  "/:id/terminate",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.terminate,
);
router.post(
  "/:id/disputes",
  authenticate,
  requirePermission("agreements:manage"),
  AgreementCtrl.openCompanyDispute,
);
router.post(
  "/:id/countersign",
  authenticate,
  requirePermission("agreements:countersign"),
  AgreementCtrl.countersign,
);

export default router;
