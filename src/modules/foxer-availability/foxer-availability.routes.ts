import express from "express";
import FoxerAvailabilityCtrl from "./foxer-availability.controller";
import {
  authenticate,
  requirePermission,
} from "../../middleware/auth.middleware";

const router = express.Router();

// Public — the days a client can't book this Foxer (booked or blocked,
// without saying which). Used by the Match calendar.
router.get("/foxers/:id", FoxerAvailabilityCtrl.unavailableDates);

// A Provider or Event Foxer's own blocked days. Every read and write is scoped
// to the session user in the service.
router.get(
  "/me",
  authenticate,
  requirePermission("calendar:self"),
  FoxerAvailabilityCtrl.listMine,
);
router.post(
  "/me",
  authenticate,
  requirePermission("calendar:self"),
  FoxerAvailabilityCtrl.block,
);
router.delete(
  "/me/:id",
  authenticate,
  requirePermission("calendar:self"),
  FoxerAvailabilityCtrl.unblock,
);

export default router;
