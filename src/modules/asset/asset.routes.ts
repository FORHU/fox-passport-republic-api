import express from "express";
import AssetCtrl from "./asset.controller";
import {
  authenticate,
  optionalAuth,
  requirePermission,
} from "../../middleware/auth.middleware";

const router = express.Router();

// Public routes
// optionalAuth: the owner (or an admin) also gets rejection reasons (D6).
router.get("/", optionalAuth, AssetCtrl.getAssets);
router.get("/browse", AssetCtrl.browseAssets);
// Public, but a listing that is deleted or not live is shown only to its owner
// or an admin, so signing in is optional here (api#683).
router.get("/:id", optionalAuth, AssetCtrl.getAssetById);

// Protected routes
router.post(
  "/create",
  authenticate,
  requirePermission("asset:manage"),
  AssetCtrl.createAsset,
);
router.put(
  "/:id",
  authenticate,
  requirePermission("asset:manage"),
  AssetCtrl.updateAsset,
);
router.delete(
  "/:id",
  authenticate,
  requirePermission("asset:manage"),
  AssetCtrl.deleteAsset,
);

// Approve/reject moved to admin.routes.ts (AdminCtrl) — this pair had
// diverged from it (no XP award, no socket announce) and this app only ever
// called the admin path. See docs/NEXT.md.

export default router;
