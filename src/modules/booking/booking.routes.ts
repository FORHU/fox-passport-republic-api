import EventChatSvc from "../event-chat/event-chat.service";
import { sendServerError } from "../../utils/errors";
import express from "express";
import BookingProblemCtrl from "../booking-problem/booking-problem.controller";
import BookingCtrl from "./booking.controller";
import AttendeeCtrl from "./attendee.controller";
import { bookingVisible } from "./booking-visible.middleware";
import BookingVisibilityCtrl from "../booking-visibility/booking-visibility.controller";
import InvitationCtrl from "../invitation/invitation.controller";
import { privateNoStore } from "../../middleware/no-store.middleware";
import { authenticate, optionalAuth } from "../../middleware/auth.middleware";

const router = express.Router();
// Tickets and invitations here can carry a private address (api#840).
router.use(privateNoStore);

// ========== MULTI-STEP BOOKING ROUTES ==========
router.post("/from-template", authenticate, BookingCtrl.bookFromTemplate); // Book directly from an approved template
router.post("/draft", authenticate, BookingCtrl.createDraftBooking); // Step 1: Create draft
router.get("/venue-price-preview", authenticate, BookingCtrl.previewVenuePrice); // must be before /:id
router.get(
  "/package-price-preview",
  authenticate,
  BookingCtrl.previewPackagePrice,
); // must be before /:id
// What listings would add to a package before it is booked.
router.get(
  "/package-extra-prices",
  authenticate,
  BookingCtrl.previewPackageExtras,
); // must be before /:id
router.get(
  "/schedule-conflicts",
  authenticate,
  BookingCtrl.getScheduleConflicts,
); // must be before /:id

// ========== MARKETPLACE (PHASE B) ROUTES ==========
// Ad-hoc item add. Remove/confirm/reject reuse the existing, centralized
// PATCH /event-transactions/:id/review endpoint (action: confirm|reject|
// cancel) — TransactionStatusSvc already authorizes each action against the
// actual actor (provider for confirm/reject, booking owner for cancel), so
// a second, booking-scoped "remove" route would just be a thinner
// duplicate of the same call.
router.post(
  "/:id/items",
  authenticate,
  bookingVisible,
  BookingCtrl.addAdHocItem,
);
// What each listing would add to the total, everything included.
router.get(
  "/:id/items/prices",
  authenticate,
  bookingVisible,
  BookingCtrl.previewAddedItems,
);

// ========== CANCELLATION & REFUND ROUTES ==========
router.post(
  "/:id/cancel/check",
  authenticate,
  bookingVisible,
  BookingCtrl.cancelCheck,
);
router.post(
  "/:id/cancel",
  authenticate,
  bookingVisible,
  BookingCtrl.cancelBooking,
);
// The event's host leaves an unpaid booking they cannot attend (ADR 0011).
router.post(
  "/:id/decline",
  authenticate,
  bookingVisible,
  BookingCtrl.hostDecline,
);

// ========== GUEST MANAGEMENT ROUTES ==========
router.post(
  "/:id/finalize",
  authenticate,
  bookingVisible,
  BookingCtrl.finalizeGuests,
);
router.post(
  "/:id/reopen-guests",
  authenticate,
  bookingVisible,
  BookingCtrl.reopenGuests,
);
// "Open group chat" (api#645): the chat's id, for someone who is in it.
router.get("/:id/chat", authenticate, async (req, res) => {
  try {
    const data = await EventChatSvc.forBooking(req.params.id, req.user!.userId);
    res.json({ success: true, data });
  } catch (e) {
    sendServerError(res, e, { success: true });
  }
});
router.post(
  "/:bookingId/attendees",
  authenticate,
  bookingVisible,
  AttendeeCtrl.addGuest,
);
router.put(
  "/:id/attendees",
  authenticate,
  bookingVisible,
  BookingCtrl.appendAttendees,
);
router.delete("/attendees/:id", authenticate, AttendeeCtrl.removeGuest);
// A new invitation link for one guest (api#569); InvitationSvc checks the
// session user made the booking. On validate-rbac-guards' allow-list.
router.post(
  "/attendees/:id/invitation/resend",
  authenticate,
  InvitationCtrl.resend,
);
// Another account asking for an invitation (api#840): only the citizen who
// booked sees and answers it, which InvitationClaimSvc checks. On
// validate-rbac-guards' allow-list.
router.get(
  "/:bookingId/invitation-claims",
  authenticate,
  InvitationCtrl.listClaims,
);
router.patch(
  "/invitation-claims/:claimId",
  authenticate,
  InvitationCtrl.decideClaim,
);
// The invited guest reads their invitation by guest id, from the in-app
// notice (mobile#569). InvitationSvc checks the session user is the guest.
// On validate-rbac-guards' allow-list.
router.get(
  "/attendees/:id/invitation",
  authenticate,
  InvitationCtrl.viewAsAccount,
);
// The guest's A4 letter (api#573); InvitationSvc checks the session user is
// the guest or the citizen who booked. On validate-rbac-guards' allow-list.
router.get(
  "/attendees/:id/invitation/letter",
  authenticate,
  InvitationCtrl.letterAsAccount,
);
// static routes must come before /:id dynamic routes
// Check-in is authorized per Event in BookingSvc via AppointmentAccess — the
// Event Owner, their Organizers and Check-in Helpers, and the staff of the
// Venue it is held at on the day. None of them need a global permission, so
// a route-level `booking:check-in` here shut every helper out before the real
// check could run. On validate-rbac-guards' allow-list.
// The ticket-code routes stay until web and mobile both scan personal QRs.
router.patch("/check-in", authenticate, BookingCtrl.checkInBooking);
router.patch("/attendees/check-in", authenticate, BookingCtrl.checkInAttendee);
// The door scans a citizen's personal QR (api#605); same per-Event check.
router.patch("/check-in/person", authenticate, BookingCtrl.checkInPerson);
router.patch(
  "/attendees/:id/respond",
  optionalAuth,
  AttendeeCtrl.respondToInvite,
);

// ========== PRIVATE OR PUBLIC (api#547) ==========
// The citizen who booked only: BookingVisibilitySvc checks it.
router.get("/:id/visibility", authenticate, BookingVisibilityCtrl.get);
router.put("/:id/visibility", authenticate, BookingVisibilityCtrl.set);

// ========== STANDARD BOOKING CRUD ROUTES ==========
router.get("/availability", BookingCtrl.getAvailability); // must be before /:id
// Bookings include the customer's name and email, so this requires a session
// and the service scopes results to what the caller is party to. It was public.
router.get("/", authenticate, BookingCtrl.getAllBookings);
router.get("/upcoming", authenticate, BookingCtrl.getUpcomingBookings); // must be before /:id
// The events the signed-in account is a guest at (api#844); its own entries only.
router.get("/invited", authenticate, InvitationCtrl.listInvited);
router.get("/user/:userId", authenticate, BookingCtrl.getUserBookings);
// Price review is a Citizen self-service action; the service enforces booking
// ownership and returns 404 for anyone else.
router.get(
  "/:id/supplier-withdrawal-price-review",
  authenticate,
  BookingCtrl.getSupplierWithdrawalPriceReview,
);
router.post(
  "/:id/supplier-withdrawal-price-review/accept",
  authenticate,
  BookingCtrl.acceptSupplierWithdrawalPriceReview,
);
router.get("/:id", authenticate, BookingCtrl.getBookingById); // BookingSvc.getBookingForViewer decides who
router.post("/create", authenticate, BookingCtrl.createBooking);
router.post(
  "/:id/confirm",
  authenticate,
  bookingVisible,
  BookingCtrl.confirmBooking,
);

// ========== LIFECYCLE ROUTES (mirrors asset-booking.routes.ts / service-booking.routes.ts) ==========
router.patch(
  "/:id/status",
  authenticate,
  bookingVisible,
  BookingCtrl.updateStatus,
);

router.patch(
  "/:id/confirm-arrival",
  authenticate,
  bookingVisible,
  BookingCtrl.confirmArrival,
);

// A problem with a paid booking (api#1000): the person who booked only, 404 for
// anyone else (BookingProblemSvc). Holds the booking's payouts.
router.get("/:id/problems", authenticate, BookingProblemCtrl.listMine);
router.post("/:id/problems", authenticate, BookingProblemCtrl.report);

export default router;
