import express from "express";
import BookingProblemCtrl from "../booking-problem/booking-problem.controller";
import ChargebackAssessmentCtrl from "../payment/chargeback-assessment.controller";
import AdminCtrl from "./admin.controller";
import BookingCtrl from "../booking/booking.controller";
import PayoutCtrl from "../payout/payout.controller";
import StripeLedgerCtrl from "../stripe-ledger/stripe-ledger.controller";
import {
  authenticate,
  requirePermission,
} from "../../middleware/auth.middleware";
import ReportsController from "../reports/reports.controller";

const router = express.Router();

router.get(
  "/reports",
  authenticate,
  requirePermission("queue:read"),
  ReportsController.getAdminReports,
);
router.patch(
  "/reports/:id/resolve",
  authenticate,
  requirePermission("queue:decide"),
  ReportsController.resolveReport,
);

// Role assignment — the only routes that hand out capability directly, so they
// are gated on the narrowest permission in the table.
router.patch(
  "/users/:id/system-role",
  authenticate,
  requirePermission("roles:assign"),
  AdminCtrl.changeSystemRole,
);
router.patch(
  "/users/:id/role-types",
  authenticate,
  requirePermission("roles:assign"),
  AdminCtrl.changeRoleTypes,
);
router.delete(
  "/users/:id",
  authenticate,
  requirePermission("users:manage"),
  AdminCtrl.deleteUser,
);

// Stats
router.get(
  "/stats",
  authenticate,
  requirePermission("admin:access"),
  AdminCtrl.getStats,
);

// Venues
router.get(
  "/venues",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getAllVenues,
);
router.get(
  "/venues/pending",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getPendingVenues,
);
router.patch(
  "/venues/:id/approve",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.approveVenue,
);
router.patch(
  "/venues/:id/reject",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.rejectVenue,
);

// Assets (equipment)
router.get(
  "/assets",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getAllAssets,
);
router.get(
  "/assets/pending",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getPendingAssets,
);
router.patch(
  "/assets/:id/approve",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.approveAsset,
);
router.patch(
  "/assets/:id/reject",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.rejectAsset,
);

// Services
router.get(
  "/services",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getAllServices,
);
router.get(
  "/services/pending",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getPendingServices,
);
router.patch(
  "/services/:id/approve",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.approveService,
);
router.patch(
  "/services/:id/reject",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.rejectService,
);

// Event Templates (content moderation — controls what shows on category pages)
router.get(
  "/event-templates",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getAllEventTemplates,
);
router.get(
  "/event-templates/pending",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getPendingEventTemplates,
);
router.patch(
  "/event-templates/:id/approve",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.approveEventTemplate,
);
router.patch(
  "/event-templates/:id/reject",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.rejectEventTemplate,
);

// Bookings
router.get(
  "/bookings",
  authenticate,
  requirePermission("bookings:read:all"),
  BookingCtrl.getAllBookings,
);

// Asset Booking Disputes
router.get(
  "/asset-bookings/disputes",
  authenticate,
  requirePermission("disputes:resolve"),
  AdminCtrl.getAssetBookingDisputes,
);
router.patch(
  "/asset-bookings/:id/resolve",
  authenticate,
  requirePermission("disputes:resolve"),
  AdminCtrl.resolveAssetBookingDispute,
);

// Service Booking Disputes
router.get(
  "/service-bookings/disputes",
  authenticate,
  requirePermission("disputes:resolve"),
  AdminCtrl.getServiceBookingDisputes,
);
router.patch(
  "/service-bookings/:id/resolve",
  authenticate,
  requirePermission("disputes:resolve"),
  AdminCtrl.resolveServiceBookingDispute,
);

// Problems reported on event, venue and package bookings (api#1000).
router.get(
  "/booking-problems",
  authenticate,
  requirePermission("disputes:resolve"),
  BookingProblemCtrl.list,
);
router.patch(
  "/booking-problems/:id",
  authenticate,
  requirePermission("disputes:resolve"),
  BookingProblemCtrl.decide,
);

// Disputes & Refunds
router.get(
  "/disputes",
  authenticate,
  requirePermission("disputes:resolve"),
  AdminCtrl.getDisputes,
);
router.patch(
  "/disputes/:id/resolve",
  authenticate,
  requirePermission("disputes:resolve"),
  AdminCtrl.resolveDispute,
);
router.get(
  "/refunds",
  authenticate,
  requirePermission("refunds:manage"),
  AdminCtrl.getAllRefunds,
);
// Payouts that didn't reach their recipient (api#363): list, and retry one.
router.get(
  "/payouts",
  authenticate,
  requirePermission("payments:read:all"),
  PayoutCtrl.listForAdmin,
);
router.post(
  "/payouts/:id/retry",
  authenticate,
  requirePermission("payments:manage"),
  PayoutCtrl.retry,
);
// Payout holds (api#609): admins only, not queue secretaries.
router.get(
  "/payout-holds",
  authenticate,
  requirePermission("payouts:hold"),
  PayoutCtrl.listHolds,
);
router.post(
  "/payouts/:id/hold",
  authenticate,
  requirePermission("payouts:hold"),
  PayoutCtrl.placeHold,
);
router.post(
  "/payouts/:id/hold/release",
  authenticate,
  requirePermission("payouts:hold"),
  PayoutCtrl.releaseHold,
);
router.post(
  "/users/:id/payout-hold",
  authenticate,
  requirePermission("payouts:hold"),
  PayoutCtrl.placeHold,
);
router.post(
  "/users/:id/payout-hold/release",
  authenticate,
  requirePermission("payouts:hold"),
  PayoutCtrl.releaseHold,
);
// What Stripe charged us by kind (D20), and what doesn't match our records.
router.get(
  "/stripe-costs",
  authenticate,
  requirePermission("payments:read:all"),
  StripeLedgerCtrl.costs,
);
router.get(
  "/stripe-mismatches",
  authenticate,
  requirePermission("payments:read:all"),
  StripeLedgerCtrl.mismatches,
);
// Stripe chargebacks (charge.dispute.*), recorded by the webhook.
router.get(
  "/payment-disputes",
  authenticate,
  requirePermission("disputes:resolve"),
  PayoutCtrl.listPaymentDisputes,
);
// What FoxPassport lost on Tokens spent before their payment was undone (D19).
router.get(
  "/wallet-losses",
  authenticate,
  requirePermission("payments:read:all"),
  PayoutCtrl.listWalletLosses,
);
// Refunded money that people who were already paid still hold (D21).
router.get(
  "/supplier-balances",
  authenticate,
  requirePermission("payments:read:all"),
  PayoutCtrl.listSupplierBalances,
);
router.get(
  "/payment-disputes/:id/assessments",
  authenticate,
  requirePermission("disputes:resolve"),
  ChargebackAssessmentCtrl.list,
);
router.post(
  "/payment-disputes/:id/assessments",
  authenticate,
  requirePermission("disputes:resolve"),
  ChargebackAssessmentCtrl.assess,
);
// Retired, answers 410 (api#939): refunds are sent by Stripe.
router.post(
  "/refunds/manual",
  authenticate,
  requirePermission("refunds:manage"),
  AdminCtrl.manualRefund,
);
router.get(
  "/refund-failures",
  authenticate,
  requirePermission("refunds:manage"),
  AdminCtrl.getFailedRefunds,
);
// Refunds made in Stripe's dashboard that may be for several payouts, and what
// an admin says they were for (api#938).
router.get(
  "/refunds/unassigned",
  authenticate,
  requirePermission("refunds:manage"),
  AdminCtrl.getUnassignedRefunds,
);
router.post(
  "/refunds/:id/assign",
  authenticate,
  requirePermission("refunds:manage"),
  AdminCtrl.assignRefund,
);
router.get(
  "/refunds/:id/failure-reason",
  authenticate,
  requirePermission("refunds:manage"),
  AdminCtrl.getRefundFailureReason,
);
router.post(
  "/refunds/:id/retry",
  authenticate,
  requirePermission("refunds:manage"),
  AdminCtrl.retryRefund,
);
// Retired, answers 410 (api#939): retry or reject the refund instead.
router.post(
  "/refunds/:id/resolve-manual",
  authenticate,
  requirePermission("refunds:manage"),
  AdminCtrl.resolveManualRefund,
);
// An event or venue booking: all of it, one item, or borne by FoxPassport.
router.post(
  "/bookings/:id/refund",
  authenticate,
  requirePermission("refunds:manage"),
  AdminCtrl.refundBooking,
);
// Itemized (single asset/service transaction) refund — Phase B marketplace
// admin capability, sent by Stripe.
router.post(
  "/transactions/:id/refund",
  authenticate,
  requirePermission("refunds:manage"),
  AdminCtrl.itemizedRefund,
);

// Events (booking requests)
router.get(
  "/events",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getAllEvents,
);
router.get(
  "/events/pending",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getPendingEvents,
);
// Ended with bookings and nobody checked in (EventRequestSvc.flagUnattendedPast).
router.get(
  "/events/needs-review",
  authenticate,
  requirePermission("queue:read"),
  AdminCtrl.getEventsNeedingReview,
);
// Settle one booking of an Event in that list: { outcome: "attended" | "noShow" }.
router.patch(
  "/bookings/:id/review-outcome",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.settleBookingForReview,
);
router.patch(
  "/events/:id/approve",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.approveEvent,
);
router.patch(
  "/events/:id/reject",
  authenticate,
  requirePermission("queue:decide"),
  AdminCtrl.rejectEvent,
);

export default router;
