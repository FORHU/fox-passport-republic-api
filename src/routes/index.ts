import express from "express";
import authRoutes from "../modules/auth/auth.routes";
import usersRoutes from "../modules/users/users.routes";
import profileRoutes from "../modules/profile/profile.routes";
import roleRequestRoutes from "../modules/role-request/role-request.routes";
import categoryRoutes from "../modules/category/category.routes";
import venueRoutes from "../modules/venue/venue.routes";
import paymentRoutes from "../modules/payment/payment.routes";
import reviewRoutes from "../modules/review/review.routes";
import favoriteRoutes from "../modules/favorite/favorite.routes";
import assetRoutes from "../modules/asset/asset.routes";
import serviceRoutes from "../modules/service/service.routes";
import serviceBookingRoutes from "../modules/service-booking/service-booking.routes";
import assetBookingRoutes from "../modules/asset-booking/asset-booking.routes";
import s3Routes from "../modules/s3/s3.routes";
import fileRoutes from "../modules/file/file.routes";
import adminRoutes from "../modules/admin/admin.routes";
import eventTemplateRoutes from "../modules/event-template/event-template.routes";
import eventRequestRoutes from "../modules/event-request/event-request.routes";
import eventTransactionRoutes from "../modules/event-transaction/event-transaction.routes";
import matchRoutes from "../modules/match/match.routes";
import matchRequestRoutes from "../modules/match-request/match-request.routes";
import bookingRoutes from "../modules/booking/booking.routes";
import publicEventRoutes from "../modules/public-event/public-event.routes";
import publicAgreementRoutes from "../modules/public-agreement/public-agreement.routes";
import agreementRoutes from "../modules/agreement/agreement.routes";
import agreementAdminRoutes from "../modules/agreement/agreement-admin.routes";
import consentRoutes from "../modules/consent/consent.routes";
import invitationRoutes from "../modules/invitation/invitation.routes";
import personalCodeRoutes from "../modules/personal-code/personal-code.routes";
import notificationRoutes from "../modules/notifications/user-notification.routes";
import stripeConnectRoutes from "../modules/stripe-connect/stripe-connect.routes";
import payoutRoutes from "../modules/payout/payout.routes";
import cancellationPolicyRoutes from "../modules/cancellation-policy/cancellation-policy.routes";
import waitlistRoutes from "../modules/waitlist/waitlist.routes";
import locationsRoutes from "../modules/locations/locations.routes";
import passportRoutes from "../modules/passport/passport.routes";
import rewardRoutes from "../modules/reward/reward.routes";
import perkRoutes from "../modules/perk/perk.routes";
import onboardingRoutes from "../modules/onboarding/onboarding.routes";
import foxerScoreRoutes from "../modules/foxer-score/foxer-score.routes";
import achievementRoutes from "../modules/achievement/achievement.routes";
import milestoneRoutes from "../modules/milestone/milestone.routes";
import leaderboardRoutes from "../modules/leaderboard/leaderboard.routes";
import analyticsRoutes from "../modules/analytics/analytics.routes";
import searchRoutes from "../modules/search/search.routes";
import conversationRoutes from "../modules/conversations/conversation.routes";
import voiceRoutes from "../modules/voice/voice.routes";
import {
  voiceRequestRoutes,
  voiceUserRoutes,
} from "../modules/voice-requests/voice-request.routes";
import feedRoutes from "../modules/feed/feed.routes";
import facebookRoutes from "../modules/facebook/facebook.routes";
import investmentRoutes from "../modules/investment/investment.routes";
import eventRoutes from "../modules/event/event.routes";
import followRoutes from "../modules/follow/follow.routes";
import referralRoutes from "../modules/referral/referral.routes";
import blockRoutes from "../modules/block/block.routes";
import placeRoutes from "../modules/place/place.routes";
import reportsRoutes from "../modules/reports/reports.routes";
import biddingRoutes from "../modules/bidding/bidding.routes";
import partnershipRoutes from "../modules/partnership/partnership.routes";
import fundingRequestRoutes from "../modules/funding-request/funding-request.routes";
import bookingEditRequestRoutes from "../modules/booking-edit-request/booking-edit-request.routes";
import checkoutRoutes from "../modules/checkout/checkout.routes";
import platformFeeConfigRoutes from "../modules/platform-fee-config/platform-fee-config.routes";
import rewardSettingsRoutes from "../modules/reward-settings/reward-settings.routes";
import rewardAdminRoutes from "../modules/reward-admin/reward-admin.routes";
import promotionRoutes from "../modules/promotion/promotion.routes";
import promotionOwnRoutes from "../modules/promotion/promotion-own.routes";
import fxRoutes from "../modules/fx/fx.routes";
import venueAffiliationRoutes from "../modules/venue-affiliation/venue-affiliation.routes";
import packageApplicationRoutes from "../modules/package-application/package-application.routes";
import appointmentRoutes from "../modules/appointment/appointment.routes";
import calendarRoutes from "../modules/calendar/calendar.routes";
import foxerAvailabilityRoutes from "../modules/foxer-availability/foxer-availability.routes";
import identityVerificationRoutes from "../modules/identity-verification/identity-verification.routes";
import redisUtil from "../utils/redis.util";

const router = express.Router();

// Stays 200 when Redis is down - the API runs without it - but says so, so an
// uptime monitor can alert on `redis: "down"`.
router.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    redis: redisUtil.getClient()?.isReady ? "up" : "down",
  });
});

router.get("/v1", (req, res) => {
  res.status(200).send("Welcome to my API");
});

// Core Routes
router.use("/v1/auth", authRoutes);
router.use("/v1/users", voiceUserRoutes);
router.use("/v1/users", usersRoutes);
router.use("/v1/profile", profileRoutes);
router.use("/v1/role-requests", roleRequestRoutes);
router.use("/v1/categories", categoryRoutes);
router.use("/v1/follows", followRoutes);
router.use("/v1/referrals", referralRoutes);
router.use("/v1/blocks", blockRoutes);
router.use("/v1/places", placeRoutes);
router.use("/v1/reports", reportsRoutes);

// Feature Routes
router.use("/v1/venues", venueRoutes);
router.use("/v1/payments", paymentRoutes);
router.use("/v1/notifications", notificationRoutes);
router.use("/v1/conversations", conversationRoutes);
router.use("/v1/voice", voiceRoutes);
router.use("/v1/voice-requests", voiceRequestRoutes);
// Booking sub-routes must be registered BEFORE the generic /:id routes
router.use("/v1/service/bookings", serviceBookingRoutes);
router.use("/v1/asset/bookings", assetBookingRoutes);
router.use("/v1/asset", assetRoutes);
router.use("/v1/service", serviceRoutes);
router.use("/v1/files", fileRoutes);
router.use("/v1/event-templates", eventTemplateRoutes);
router.use("/v1/event-requests", eventRequestRoutes);
router.use("/v1/event-transactions", eventTransactionRoutes);
// Feature Routes (Reviews & Favorites)
router.use("/v1/reviews", reviewRoutes);
router.use("/v1/favorites", favoriteRoutes);
// Legacy match flow: creates the Event and charges at once. Replaced by
// /v1/match-requests (api#525); kept until the apps move (phase 6).
router.use("/v1/matches", matchRoutes);
router.use("/v1/match-requests", matchRequestRoutes);
// Public events (api#566): before /v1/bookings, whose /:id would take "public".
router.use("/v1/bookings/public", publicEventRoutes);
// The owner's agreement before an event goes public (api#578).
router.use("/v1/public-agreements", publicAgreementRoutes);
// Foxer agreements with FoxPassport (api#942).
router.use("/v1/agreements", agreementRoutes);
router.use("/v1/admin/agreements", agreementAdminRoutes);
router.use("/v1/consent", consentRoutes);
// Guest invitations by link (api#569); public, the token is the invitation.
router.use("/v1/invitations", invitationRoutes);
// A citizen's personal QR (api#605): own code and replace need sign-in; the lookup is public.
router.use("/v1/personal-code", personalCodeRoutes);
router.use("/v1/bookings", bookingRoutes);
router.use("/v1/cancellation-policies", cancellationPolicyRoutes);
router.use("/v1/admin/platform-fee-configs", platformFeeConfigRoutes);
router.use("/v1/admin/reward-settings", rewardSettingsRoutes);
router.use("/v1/admin/rewards", rewardAdminRoutes);
router.use("/v1/admin/promotions", promotionRoutes);
router.use("/v1/promotions/mine", promotionOwnRoutes);
router.use("/v1/fx", fxRoutes);
router.use("/v1/waitlist", waitlistRoutes);
router.use("/v1/locations", locationsRoutes);
router.use("/v1/passport", passportRoutes);
router.use("/v1/rewards", rewardRoutes);
router.use("/rewards", rewardRoutes);
router.use("/v1/perks", perkRoutes);
router.use("/perks", perkRoutes);
router.use("/v1/onboarding", onboardingRoutes);
router.use("/onboarding", onboardingRoutes);
router.use("/v1/foxer-score", foxerScoreRoutes);
router.use("/v1/achievements", achievementRoutes);
router.use("/v1/milestones", milestoneRoutes);
router.use("/achievements", achievementRoutes);
router.use("/v1/leaderboard", leaderboardRoutes);
router.use("/leaderboard", leaderboardRoutes);
router.use("/v1/analytics", analyticsRoutes);
router.use("/v1/search", searchRoutes);
router.use("/v1/stripe-connect", stripeConnectRoutes);
router.use("/v1/payouts", payoutRoutes);
router.use("/v1/feed", feedRoutes);
router.use("/v1/integrations/facebook", facebookRoutes);
router.use("/v1/investments", investmentRoutes);
router.use("/v1/events", eventRoutes);
router.use("/v1/bids", biddingRoutes);
router.use("/v1/venue-affiliations", venueAffiliationRoutes);
router.use("/v1/package-applications", packageApplicationRoutes);
router.use("/v1/appointments", appointmentRoutes);
router.use("/v1/calendar", calendarRoutes);
router.use("/v1/availability", foxerAvailabilityRoutes);
router.use("/v1/identity-verification", identityVerificationRoutes);
router.use("/v1/partnerships", partnershipRoutes);
router.use("/v1/funding-requests", fundingRequestRoutes);
router.use("/v1/booking-edit-requests", bookingEditRequestRoutes);
// Central Payment checkout — mounted at bare /v1, not nested under events/
// partnerships, so it stays a self-contained module. See checkout.routes.ts.
router.use("/v1", checkoutRoutes);
// Admin Routes
router.use("/v1/admin", adminRoutes);

// S3 Routes
router.use("/v1/s3", s3Routes);

export default router;
