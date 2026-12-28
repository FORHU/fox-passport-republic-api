import express from "express";
import { asyncHandler } from "../../utils/async-handler";
import PaymentCtrl from "./payment.controller";
import {
  authenticate,
  requirePermission,
} from "../../middleware/auth.middleware";

const router = express.Router();

// Stripe — webhook must remain public (called by Stripe, not the client).
// asyncHandler: a thrown failure must answer 5xx so Stripe retries, not hang.
router.post("/webhook", asyncHandler(PaymentCtrl.handleWebhook));

// Authenticated
router.post("/create-intent", authenticate, PaymentCtrl.createPaymentIntent);
// The caller's own saved cards (api#879): list, and remove one.
router.get("/cards", authenticate, PaymentCtrl.listCards);
router.delete("/cards/:id", authenticate, PaymentCtrl.removeCard);
router.get(
  "/transaction/:transactionId",
  authenticate,
  PaymentCtrl.getPaymentByTransactionId,
);
router.get("/booking/:bookingId", authenticate, PaymentCtrl.getBookingPayments);
router.get(
  "/booking/:bookingId/balance",
  authenticate,
  PaymentCtrl.getRemainingBalance,
);
// Retired, answer 410 (api#939): Stripe records what is paid and refunded.
router.post(
  "/create",
  authenticate,
  requirePermission("payments:manage"),
  PaymentCtrl.createPayment,
);
router.put(
  "/:id",
  authenticate,
  requirePermission("payments:manage"),
  PaymentCtrl.updatePayment,
);

// Admin only
router.get(
  "/",
  authenticate,
  requirePermission("payments:read:all"),
  PaymentCtrl.getAllPayments,
);

export default router;
