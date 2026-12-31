import express from "express";
import PlatformFeeConfigCtrl from "./platform-fee-config.controller";
import FeePolicyCtrl from "../fee-policy/fee-policy.controller";
import {
  authenticate,
  requirePermission,
} from "../../middleware/auth.middleware";

const router = express.Router();

// Admin-only throughout — unlike cancellation policies, citizens never need
// to see platform fee rules directly (the fee is folded into the price
// they're shown, not a policy they choose between).
router.get(
  "/",
  authenticate,
  requirePermission("fees:manage"),
  PlatformFeeConfigCtrl.getAll,
);
// Before /:id. The one service fee: drafted, compared, then activated.
const manage = [authenticate, requirePermission("fees:manage")];
router.get("/policy", manage, FeePolicyCtrl.overview);
router.put("/policy/draft", manage, FeePolicyCtrl.saveDraft);
router.delete("/policy/draft", manage, FeePolicyCtrl.discardDraft);
router.post("/policy/draft/activate", manage, FeePolicyCtrl.activate);
router.post("/policy/legacy", manage, FeePolicyCtrl.returnToLegacy);
router.get(
  "/settings",
  authenticate,
  requirePermission("fees:manage"),
  PlatformFeeConfigCtrl.settings,
);
router.put(
  "/settings/:key",
  authenticate,
  requirePermission("fees:manage"),
  PlatformFeeConfigCtrl.setSetting,
);
router.get(
  "/preview",
  authenticate,
  requirePermission("fees:manage"),
  PlatformFeeConfigCtrl.preview,
);
router.get(
  "/:id",
  authenticate,
  requirePermission("fees:manage"),
  PlatformFeeConfigCtrl.getById,
);
router.get(
  "/:id/history",
  authenticate,
  requirePermission("fees:manage"),
  PlatformFeeConfigCtrl.history,
);
router.post(
  "/",
  authenticate,
  requirePermission("fees:manage"),
  PlatformFeeConfigCtrl.create,
);
router.put(
  "/:id",
  authenticate,
  requirePermission("fees:manage"),
  PlatformFeeConfigCtrl.update,
);
router.delete(
  "/:id",
  authenticate,
  requirePermission("fees:manage"),
  PlatformFeeConfigCtrl.remove,
);

export default router;
