import { Router } from "express";
import FundingRequestCtrl from "./funding-request.controller";
import {
  authenticate,
  requirePermission,
} from "../../middleware/auth.middleware";

const router = Router();

// Event Foxers ask; the service checks the Event is theirs.
router.post(
  "/",
  authenticate,
  requirePermission("template:manage"),
  FundingRequestCtrl.create,
);

// The open board is for Investors.
router.get(
  "/open",
  authenticate,
  requirePermission("partnership:propose"),
  FundingRequestCtrl.listOpen,
);

router.get("/mine", authenticate, FundingRequestCtrl.listMine);
router.get("/:id", authenticate, FundingRequestCtrl.get);
router.patch("/:id/close", authenticate, FundingRequestCtrl.close);

export default router;
