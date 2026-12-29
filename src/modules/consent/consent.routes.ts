import express from "express";
import ConsentCtrl from "./consent.controller";
import {
  authenticate,
  requirePermission,
} from "../../middleware/auth.middleware";

const router = express.Router();

// Public document lookup lets signup and checkout render the exact bytes whose
// hash they submit. A draft is visibly marked and never counts as final proof.
router.get("/documents/current", ConsentCtrl.current);
router.get("/documents/:type/:version", ConsentCtrl.document);
router.get(
  "/cancellation-policy/:kind/:id",
  authenticate,
  ConsentCtrl.cancellationPolicy,
);

// Acceptance records always use the authenticated session, never a body userId.
router.post("/acceptances", authenticate, ConsentCtrl.accept);
router.post("/optional-preferences", authenticate, ConsentCtrl.optional);
router.get("/acceptances/mine", authenticate, ConsentCtrl.mine);

// Draft creation is an admin action and is audited before the API returns.
router.post(
  "/admin/documents/drafts",
  authenticate,
  requirePermission("admin:access"),
  ConsentCtrl.createDraft,
);
router.get(
  "/admin/acceptances/users/:userId",
  authenticate,
  requirePermission("admin:access"),
  ConsentCtrl.forUser,
);

export default router;
