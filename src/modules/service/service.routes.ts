import express from "express";
import ServiceCtrl from "./service.controller";
import {
  authenticate,
  optionalAuth,
  requirePermissionAny,
} from "../../middleware/auth.middleware";

const router = express.Router();

// Public routes. Signed-in is optional: only a service's owner (or an admin
// working the queue) sees it while it's paused, archived or not yet approved.
router.get("/", optionalAuth, ServiceCtrl.getServices);
router.get("/browse", ServiceCtrl.browseServices);
router.get("/:id", optionalAuth, ServiceCtrl.getServiceById);

// Protected routes. `performer:manage` sits alongside `service:manage` since
// performer-category Service rows need `performer:manage` — the
// category-specific check (which of the two a given `category` requires)
// happens in the controller, once `category` is known; this route-level
// gate only asks "does the caller hold either."
router.post(
  "/create",
  authenticate,
  requirePermissionAny(["service:manage", "performer:manage"]),
  ServiceCtrl.createService,
);
router.put(
  "/:id",
  authenticate,
  requirePermissionAny(["service:manage", "performer:manage"]),
  ServiceCtrl.updateService,
);
router.delete(
  "/:id",
  authenticate,
  requirePermissionAny(["service:manage", "performer:manage"]),
  ServiceCtrl.deleteService,
);

// Approve/reject moved to admin.routes.ts (AdminCtrl) — this pair had
// diverged from it (no XP award, no socket announce) and this app only ever
// called the admin path. See docs/NEXT.md.

export default router;
