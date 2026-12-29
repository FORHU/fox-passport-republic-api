import express from "express";
import ServiceBookingCtrl from "./service-booking.controller";
import { authenticate, optionalAuth } from "../../middleware/auth.middleware";

const router = express.Router();

// Public — availability check (must be before /:id). Signed-in is optional:
// the owner still sees the calendar of a service they paused.
router.get("/availability", optionalAuth, ServiceBookingCtrl.getAvailability);

// Protected — live price preview for checkout, incl. voucher validation (must be before /:id)
router.get("/price-preview", authenticate, ServiceBookingCtrl.previewPrice);

// Public — list bookings (filtered by ?userId or ?ownerId)
router.get("/", authenticate, ServiceBookingCtrl.getAll);

// Public — single booking detail
router.get("/:id", authenticate, ServiceBookingCtrl.getById);

// Protected — create a booking
router.post("/", authenticate, ServiceBookingCtrl.create);

// Protected — confirm payment after Stripe redirect
router.post("/:id/confirm", authenticate, ServiceBookingCtrl.confirmPayment);

// Protected — provider or booker updates status (e.g. active, completed)
router.patch("/:id/status", authenticate, ServiceBookingCtrl.updateStatus);

// Protected — what cancelling would refund; changes nothing
router.get(
  "/:id/cancel-preview",
  authenticate,
  ServiceBookingCtrl.previewCancel,
);

// Protected — cancel booking
router.delete("/:id", authenticate, ServiceBookingCtrl.cancel);

// Protected — client confirms the service was done; it completes, and
// is paid out, 72 hours after that or after it ends (api#984)
router.patch(
  "/:id/confirm-arrival",
  authenticate,
  ServiceBookingCtrl.confirmArrival,
);

// Protected — client reports no-show / problem (disputes escrow)
router.patch("/:id/dispute", authenticate, ServiceBookingCtrl.dispute);

// Protected — owner cancels because they can't deliver; always a full refund
router.patch(
  "/:id/provider-cancel",
  authenticate,
  ServiceBookingCtrl.providerCancel,
);

export default router;
