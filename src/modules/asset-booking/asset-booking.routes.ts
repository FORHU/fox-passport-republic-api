import express from "express";
import AssetBookingCtrl from "./asset-booking.controller";
import { authenticate } from "../../middleware/auth.middleware";

const router = express.Router();

// Public — availability check (must be before /:id)
router.get("/availability", AssetBookingCtrl.getAvailability);

// Protected — live price preview for checkout, incl. voucher validation (must be before /:id)
router.get("/price-preview", authenticate, AssetBookingCtrl.previewPrice);

// Public — list bookings (filtered by ?userId or ?ownerId)
router.get("/", authenticate, AssetBookingCtrl.getAll);

// Public — single booking detail
router.get("/:id", authenticate, AssetBookingCtrl.getById);

// Protected — create a booking
router.post("/", authenticate, AssetBookingCtrl.create);

// Protected — confirm payment after Stripe redirect
router.post("/:id/confirm", authenticate, AssetBookingCtrl.confirmPayment);

// Protected — provider or booker updates status (e.g. active, returned)
router.patch("/:id/status", authenticate, AssetBookingCtrl.updateStatus);

// Protected — what cancelling would refund; changes nothing
router.get("/:id/cancel-preview", authenticate, AssetBookingCtrl.previewCancel);

// Protected — cancel booking
router.delete("/:id", authenticate, AssetBookingCtrl.cancel);

// Protected — client confirms the gear arrived; it completes, and
// is paid out, 72 hours after that or after it ends (api#984)
router.patch(
  "/:id/confirm-arrival",
  authenticate,
  AssetBookingCtrl.confirmArrival,
);

// Protected — client reports no-show / problem (disputes escrow)
router.patch("/:id/dispute", authenticate, AssetBookingCtrl.dispute);

// Protected — owner cancels because they can't deliver; always a full refund
router.patch(
  "/:id/provider-cancel",
  authenticate,
  AssetBookingCtrl.providerCancel,
);

export default router;
