#!/usr/bin/env node
/**
 * RBAC guard scan — `RBAC-PLAN.md` Phase 4, items 3 and 5.
 *
 * Two checks, over every `*.routes.ts` file under `src/modules`:
 *
 *   1. **No role-name guards outside `permissions.ts`.** `requireRole`,
 *      `requireAdmin` and `requireHost` are deprecated in favour of
 *      `requirePermission`; a route file that calls any of them directly is a
 *      regression back to the model the RBAC migration removed. This check is
 *      unconditional and fails the build the moment any file uses one —
 *      there is no allow-list, because there is no legitimate reason for a
 *      route file to reach for a role name again.
 *
 *      Not hypothetical: `bidding.routes.ts` and `partnership.routes.ts` both
 *      shipped with `requireRole(...)` on 13 Sep, after `RBAC-PLAN.md` had
 *      already recorded "zero call sites remain" — proof this check would
 *      have caught something that actually happened, not just something that
 *      theoretically could.
 *
 *   2. **Every authenticated route carries a capability check.** A
 *      `router.<verb>()` registration that carries `authenticate` (directly,
 *      or inherited from a preceding `router.use(authenticate)` in the same
 *      file) must also carry `requirePermission(...)`, or appear on the
 *      allow-list below with a reason. This one *is* allow-listed, because
 *      "authenticated but correctly guarded by ownership inside the service,
 *      not by a route-level permission" is a real and common shape here (a
 *      citizen reading their own profile, for instance) — RBAC-PLAN.md §Phase
 *      4 item 5 calls this out explicitly rather than pretending every one of
 *      these is a bug.
 *
 * Run: `node tools/validate-rbac-guards.mjs`
 *
 * Status: check 1 is enforced (exits non-zero on any hit — there is nothing to
 * allow-list). Check 2 is a regression gate against the current audited
 * baseline: it fails when a change adds authenticated routes without a
 * capability check. Use `--report` when deliberately auditing the baseline.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "../src/modules");

const REPORT_ONLY = process.argv.includes("--report");
// Existing ownership-guarded routes are tracked separately while the route
// audit is completed. New unguarded routes must not increase this number.
// 179: GET /milestones/me (RR-6), a read of the caller's own progress scoped by
// the session user id, like achievements/me and rewards/me. Approved by the
// task owner on 2026-11-12.
// 173: routes guarded by `requirePermissionAny` are now counted as guarded
// (api#460, 2026-11-24); they were miscounted before.
const MAX_UNGUARDED_ROUTES = 173;

/**
 * Routes that are `authenticate`d but deliberately have no `requirePermission`
 * — each entry needs a reason, because an entry with no reason is exactly the
 * kind of thing this scan exists to stop accumulating silently. Keyed as
 * `"<module>.routes.ts <METHOD> <path>"`, matching how violations are printed
 * below so an entry can be copy-pasted from the report straight into here.
 *
 * Empty today, deliberately: no route has been individually re-audited and
 * signed off yet. That is the work `RBAC-PLAN.md` Phase 4 item 5 still owes;
 * this file does not pretend to have done it by shipping a guessed list.
 */
const ALLOW_LIST = new Set([
  // "users.routes.ts GET /:id/profile — self-service, no separate permission needed",

  // Consent evidence (api#982). The policy endpoint answers only for the
  // caller's own event/gear/service booking; acceptance and optional preference
  // routes derive userId from the session; the records route reads only that
  // session user's own evidence. Admin reads and draft creation carry
  // `admin:access` and are audited in ConsentSvc.
  "consent.routes.ts GET /cancellation-policy/:kind/:id",
  "consent.routes.ts POST /acceptances",
  "consent.routes.ts POST /optional-preferences",
  "consent.routes.ts GET /acceptances/mine",

  // The waitlist dashboard reads only the signed-in Citizen's own entries.
  "waitlist.routes.ts GET /me",

  // An Event's Foxers-only side chats. FoxerChatSvc.eventFor lets in only the
  // Event's own Foxers (its organizer, organizer team, venue and suppliers),
  // worked out from the Event itself; no role-wide permission says who they
  // are, so none applies.
  "event.routes.ts GET /:eventId/foxers",
  "event.routes.ts GET /:eventId/foxer-chats",
  "event.routes.ts POST /:eventId/foxer-chats",

  // When the caller's own gear and service bookings are paid (api#984):
  // PayoutSvc.getUpcomingForProvider reads only listings the session user owns.
  "payout.routes.ts GET /me/upcoming",

  // What cancelling a gear or service booking would refund (api#839): a read of
  // the caller's own booking; the service answers 404 to anyone else.
  "asset-booking.routes.ts GET /:id/cancel-preview",
  "service-booking.routes.ts GET /:id/cancel-preview",

  // A citizen's own personal code (api#605): read it or replace it. Both act
  // only on the signed-in caller's own code; every account is a Citizen, so no
  // capability permission applies. No admin route changes a code.
  "personal-code.routes.ts GET /me",
  "personal-code.routes.ts POST /me/replace",

  // Facebook Page sharing (api#320). Each route acts only on the caller's own
  // connection; sharing also checks in FacebookService that the caller wrote
  // the post. Self-service, so no capability permission applies.
  "facebook.routes.ts GET /",
  "facebook.routes.ts DELETE /",
  "facebook.routes.ts GET /connect-url",
  "facebook.routes.ts GET /pages",
  "facebook.routes.ts PUT /page",
  "facebook.routes.ts POST /shares",
  "facebook.routes.ts GET /shares/:postId",

  // Daily login (RR-7, api#302). Both routes read or pay only the caller's own
  // daily login, keyed by the session user and the Manila day; DailyLoginSvc
  // checks the email is verified. Self-service, so no capability permission
  // applies.
  "reward.routes.ts GET /daily-login",
  "reward.routes.ts POST /daily-login",

  // Referrals (RR-7, api#302). Both routes read or change only the caller's own
  // code and referrer, keyed by the session user; ReferralSvc checks the rest
  // (no own code, no second code, no code after a first paid booking). The apply
  // route is rate limited per account. Self-service, so no capability
  // permission applies.
  "referral.routes.ts GET /me",
  "referral.routes.ts POST /apply",

  // Voice message balance (api#658). Reads only the caller's own balance and
  // history, keyed by the session user (VoiceService.balance). Self-service, so
  // no capability permission applies.
  "voice.routes.ts GET /balance",
  // The voice shop (api#659): the catalogue is the same for everyone signed
  // in; buying and history act only on the caller's own wallet. The admin
  // routes require `rewards:manage`.
  "voice.routes.ts GET /shop",
  "voice.routes.ts POST /packages/:id/buy",
  "voice.routes.ts POST /token-packs/:id/buy",
  // The same, paid with the phone's payment sheet (off unless
  // VOICE_IN_APP_CARD_ENABLED=1): the caller's own wallet only.
  "voice.routes.ts POST /packages/:id/pay",
  "voice.routes.ts POST /token-packs/:id/pay",
  "voice.routes.ts GET /purchases",
  // Saved cards (api#879): the caller's own cards only, found through the
  // Stripe customer stored on the session user; anyone else's card answers
  // 404 (SavedCardsService.remove). Self-service, so no capability permission
  // applies.
  "payment.routes.ts GET /cards",
  "payment.routes.ts DELETE /cards/:id",

  // Guest list (api#550). Only the citizen who booked reopens their own list
  // (BookingSvc). Ownership, not a capability, so no permission applies.
  "booking.routes.ts POST /:id/reopen-guests",
  // BookingProblemSvc: the person who booked only, 404 for anyone else (api#1000).
  "booking.routes.ts GET /:id/problems",
  "booking.routes.ts POST /:id/problems",
  // Supplier withdrawal price review (D5, api#828). Both routes act only on
  // the Citizen's own booking; the service checks ownership and hides others.
  "booking.routes.ts GET /:id/supplier-withdrawal-price-review",
  "booking.routes.ts POST /:id/supplier-withdrawal-price-review/accept",
  // Guest invitations (api#569). Only the citizen who booked sends a guest a
  // new link (InvitationSvc). Ownership, not a capability.
  "booking.routes.ts POST /attendees/:id/invitation/resend",
  // Only the citizen who booked sees and answers who may use an invitation
  // (api#840); InvitationClaimSvc checks it.
  "booking.routes.ts GET /:bookingId/invitation-claims",
  "booking.routes.ts PATCH /invitation-claims/:claimId",
  // The invited guest reads their own invitation by guest id (mobile#569).
  // InvitationSvc checks the session user is that guest. Ownership, not a
  // capability.
  "booking.routes.ts GET /attendees/:id/invitation",
  // The guest's letter, checked in InvitationSvc (api#573).
  "booking.routes.ts GET /attendees/:id/invitation/letter",

  // Account setup (api#419). A Google account sets the username and password
  // it lacks. Both act only on the session user: the availability check
  // compares a username against everyone else's, and the setup refuses an
  // account that needs none and never replaces a password (ProfileSvc).
  // Self-service, so no capability permission applies.
  "profile.routes.ts GET /username-availability",
  "profile.routes.ts POST /credentials",

  // Provider specialty suggestions (api#440). Any signed-in applicant may ask
  // for a specialty the catalog lacks. The request is stored as pending under
  // the session user and grants nothing: only `categories:manage` reviewers
  // list, approve or reject it. SpecialtySuggestionSvc caps open requests per
  // person. Self-service, so no capability permission applies.
  "category.routes.ts POST /provider-specialties/suggestions",

  // Private or public events (api#547). Both routes act only on a booking the
  // session user made (BookingVisibilitySvc; anyone else gets 404). Ownership,
  // not a capability, so no permission applies.
  "booking.routes.ts GET /:id/visibility",
  "booking.routes.ts PUT /:id/visibility",

  // An admin's one-hour look at a private address (api#840). PlaceAccessSvc
  // checks `places:reveal-address` against the role in the database and
  // records the refusal, which a route guard would not.
  "place.routes.ts POST /:id/address-grants",

  // Free public events (api#566). Any signed-in citizen may browse and
  // join; PublicEventSvc keeps the rules (own event, full, started, already
  // a guest) and leaves only the joiner's own place. Self-service, so no
  // capability permission applies.
  "public-event.routes.ts GET /",
  "public-event.routes.ts GET /:id",
  "public-event.routes.ts POST /:id/join",
  "public-event.routes.ts DELETE /:id/join",
  // Someone who joined answers whether they still go once the event turned
  // private (api#577); PublicEventSvc acts only on their own place.
  "public-event.routes.ts POST /:id/answer",

  // The owner's agreement before an event goes public (api#578). Each acts
  // only on the caller's own request (the venue owner or Event Foxer asked)
  // or their own booking; PublicAgreementSvc answers 404 to anyone else.
  // Self-service, so no capability permission applies.
  "public-agreement.routes.ts GET /",
  "public-agreement.routes.ts GET /booking/:bookingId",
  "public-agreement.routes.ts POST /booking/:bookingId/accept",
  "public-agreement.routes.ts POST /:id/agree",
  "public-agreement.routes.ts POST /:id/decline",
  "public-agreement.routes.ts POST /:id/counter",

  // A Foxer's own agreements with FoxPassport (api#942): AgreementSvc answers
  // 404 for anyone else's. Applicants sign before they hold a role, so no
  // capability permission applies.
  "agreement.routes.ts GET /",
  "agreement.routes.ts GET /:id/pdf",
  "agreement.routes.ts GET /:id",
  "agreement.routes.ts POST /:id/accept",
  "agreement.routes.ts POST /:id/decline",
  // Dispute submission and history are scoped by AgreementSvc to the Foxer's
  // own signed agreement; no broader capability is required for self-service.
  "agreement.routes.ts GET /:id/disputes",
  "agreement.routes.ts POST /:id/disputes",
  "agreement.routes.ts POST /:id/disputes/:disputeId/evidence",

  // Foxer Score management console: self-service operational metrics for authenticated Foxer.
  "foxer-score.routes.ts GET /me",
  // Achievements engine: self-service personal progress and rewards evaluation for authenticated user.
  "achievement.routes.ts GET /me",
  // Appointments (docs/adr/0005). Audited 24 Sep 2026 when written. Who may
  // act is "owns this one Venue or Event" or "is the person this Appointment
  // names" — both checked in AppointmentService, and neither expressible as a
  // global permission, because the Organizer role deliberately grants none.
  // The person an Appointment names answers or leaves only their own:
  "appointment.routes.ts GET /mine",
  // Only ever describes the caller themselves:
  "appointment.routes.ts GET /access",
  "appointment.routes.ts POST /:appointmentId/accept",
  "appointment.routes.ts POST /:appointmentId/decline",
  "appointment.routes.ts POST /:appointmentId/leave",
  // An Organizer asking to join, checking whether they can, or taking a
  // request back: checked against their own role and request in the
  // service. The Organizer search is limited there to Mayors and Event Owners.
  "appointment.routes.ts GET /join-status",
  "appointment.routes.ts GET /open",
  "appointment.routes.ts GET /organizers",
  "appointment.routes.ts POST /request",
  "appointment.routes.ts POST /:appointmentId/withdraw",
  // Only the Mayor or Event Owner (or an admin holding
  // event:manage-organizers) manages the team:
  "appointment-team.routes.ts GET /",
  "appointment-team.routes.ts POST /",
  "appointment-team.routes.ts DELETE /:appointmentId",
  "appointment-team.routes.ts GET /settings",
  "appointment-team.routes.ts PATCH /settings",
  "appointment-team.routes.ts POST /:appointmentId/approve-request",
  "appointment-team.routes.ts POST /:appointmentId/decline-request",
  // Shared Inbox: who may write is checked per Venue or Event in
  // ConversationService.startInboxConversation (a booking for an Event; the
  // team, via AppointmentAccess, to start one with an attendee).
  "conversation.routes.ts POST /inbox",
  // An Event's Suppliers, for its team to message: checked per Event in
  // ConversationService.listEventSuppliers (`event:message-suppliers` via
  // AppointmentAccess — the Owner and their Organizers).
  "conversation.routes.ts GET /inbox/suppliers",
  // An event's group chat (api#645): who may use it is its member list, which
  // follows the guest list. ConversationService.sendVoice asserts the sender
  // is in it; EventChatSvc.forBooking answers 404 to anyone who isn't. No
  // global permission describes that set.
  "conversation.routes.ts POST /:id/voice",
  // "Only admins can send" in an event's group chat (api#888): the chat's own
  // owner and admins, read from its participant roles in
  // ConversationService.setAdminsOnly. No global permission describes them.
  "conversation.routes.ts PATCH /:id/admins-only",
  "booking.routes.ts GET /:id/chat",
  // Check-in: authorized per Event by AppointmentAccess.canOnEvent inside
  // BookingSvc — Owner, Organizers, Check-in Helpers, and the staff of the
  // Venue it is held at on the day. A global `booking:check-in` shut all of
  // them but the Owner out.
  "booking.routes.ts PATCH /check-in",
  "booking.routes.ts PATCH /attendees/check-in",
  "booking.routes.ts PATCH /check-in/person",
  // One booking: BookingSvc.getBookingForViewer lets in the guest, invited
  // attendees, admins, and the Event's or booked Venue's Owner and staff.
  // No single global permission describes that set.
  "booking.routes.ts GET /:id",
  // Partnership proposals: scoped per proposal in PartnershipSvc.visibleTo —
  // the proposing Partner, or the target Event's organizer or Venue's mayor.
  // No single global permission describes that set.
  "partnership.routes.ts GET /proposals",
  "partnership.routes.ts GET /proposals/:id",
  // Seeing and rejecting bids: checked per Event in BiddingSvc (Owner or
  // Organizers). Accepting still requires `bid:manage` and ownership.
  "bidding.routes.ts GET /service/event/:eventId",
  "bidding.routes.ts PATCH /service/:id/reject",
  "bidding.routes.ts GET /asset/event/:eventId",
  "bidding.routes.ts PATCH /asset/:id/reject",
  // Venue listing and calendar: checked per Venue in VenueSvc — the Mayor, its
  // Organizers (descriptive fields only; `venue:calendar`), or an affiliated
  // Event Foxer for the calendar.
  "venue.routes.ts PUT /:id",
  "venue.routes.ts POST /:id/blocked-dates",
  "venue.routes.ts DELETE /:id/blocked-dates/:date",
  // Unblocking a range: the same per-Venue check as the single-day route.
  "venue.routes.ts DELETE /:id/blocked-dates",
  // Venue affiliations: checked per Venue in VenueAffiliationSvc — the mayor
  // or its Organizers; approving one that carries an `agreedPrice` is the
  // mayor's alone.
  "venue-affiliation.routes.ts GET /venue/:venueId",
  "venue-affiliation.routes.ts PATCH /:id/approve",
  "venue-affiliation.routes.ts PATCH /:id/reject",
  // Investment hubs (BUG-08): edit, archive and soft-delete are checked per
  // hub in InvestmentSvc.findManageable — the investor who owns it, or an
  // admin holding `investments:manage`. No single global permission
  // describes "owns this one hub".
  "investment.routes.ts PATCH /:id",
  "investment.routes.ts DELETE /:id",
  "investment.routes.ts PATCH /:id/archive",
  // Owner consent (api#537): only the target Venue's Mayor or Event's Owner,
  // checked in InvestmentSvc.findForOwnerDecision (and withdrawInvestment,
  // api#630); the list is filtered to what the caller owns.
  "investment.routes.ts GET /incoming",
  "investment.routes.ts PATCH /:id/accept",
  "investment.routes.ts PATCH /:id/decline",
  "investment.routes.ts PATCH /:id/withdraw",
  // Funding requests (api#537): "mine" is filtered to the caller; one request
  // is shown to its Event Foxer or an Investor, and closed by its Event Foxer
  // only, checked in FundingRequestSvc.
  "funding-request.routes.ts GET /mine",
  "funding-request.routes.ts GET /:id",
  "funding-request.routes.ts PATCH /:id/close",
  // Booked events that lost a Supplier (ADR 0010): always the signed-in Event
  // Foxer's own events, filtered by organizerId in the service.
  "event-transaction.routes.ts GET /needs-attention",
  "event-transaction.routes.ts GET /event/:eventId",
  // Moving a booked event (ADR 0010 decision 6): EventRescheduleSvc reads and
  // proposes only for the event's own organizer.
  "event-transaction.routes.ts GET /event/:eventId/reschedule-preview",
  "event-transaction.routes.ts POST /event/:eventId/reschedule",
  // Replacing a Supplier (ADR 0010): EventEditSvc lets only the event's
  // organizer list and propose, only the booking's citizen accept or decline,
  // only the proposer withdraw, and only those two read a booking's proposals.
  "event-transaction.routes.ts GET /proposals",
  // The replacement deadline (ADR 0010): replacementForBooking lets only the
  // booking's citizen or the event's host read it.
  "event-transaction.routes.ts GET /booking/:bookingId/replacement",
  "event-transaction.routes.ts POST /proposals/:id/accept",
  "event-transaction.routes.ts POST /proposals/:id/decline",
  "event-transaction.routes.ts POST /proposals/:id/withdraw",
  // Only the booking's citizen can confirm paying a change's difference.
  "event-transaction.routes.ts POST /proposals/:id/confirm-payment",
  "event-transaction.routes.ts GET /:id/replacements",
  "event-transaction.routes.ts POST /:id/replace",
  // What a published package costs for some dates (api#850): the same for
  // everyone signed in, and it reads no booking.
  "booking.routes.ts GET /package-price-preview",
  // A booking change's price and what a booking was bought, paid and refunded
  // at (api#851). The service checks the caller is the booking's citizen, or for
  // the breakdown its provider or an admin.
  "booking-edit-request.routes.ts POST /preview",
  "booking-edit-request.routes.ts GET /breakdown",
  // The host leaves an unpaid booking (ADR 0011): the service allows only the
  // event's own organizer.
  "booking.routes.ts POST /:id/decline",
  // What an added item would cost: the service answers 404 to anyone but the
  // booking's own customer, as adding the item does.
  "booking.routes.ts GET /:id/items/prices",
  // What a public listing would add to a public, approved package: the same
  // prices the package and listing pages show, and nothing about a person.
  "booking.routes.ts GET /package-extra-prices",
  // The applicant withdraws their own open role application (api#367): the
  // service answers 404 for anyone else's request. Self-service, so no
  // capability permission applies.
  "role-request.routes.ts PATCH /:id/withdraw",
  // Places (api#518, api#519): any signed-in account may make one (every
  // account is a Citizen). PlaceSvc lets only the creator list, edit and
  // archive their own, and only the creator or an admin read one.
  "place.routes.ts POST /",
  "place.routes.ts GET /mine",
  // An event's Place (api#520): PlaceSvc.getForEvent gives the full address
  // only to the people taking part, name and city to anyone else.
  "place.routes.ts GET /event/:eventId",
  // Location changes (api#521): PlaceLocationSvc lets only the Event Owner
  // or an appointed Event Coordinator change it, only people who may see the
  // address read the history, and only a confirmed guest acknowledge.
  "place.routes.ts POST /event/:eventId/location",
  "place.routes.ts GET /event/:eventId/location-changes",
  "place.routes.ts POST /location-changes/:id/acknowledge",
  "place.routes.ts GET /:id",
  "place.routes.ts PATCH /:id",
  "place.routes.ts DELETE /:id",
  // Match requests (api#525): any signed-in account may ask (every account is
  // a Citizen). MatchRequestSvc answers 404 to anyone who isn't the request's
  // Citizen (read, cancel, pay), its Foxer (answer) or its venue's Mayor
  // (answer within 72 hours).
  "match-request.routes.ts POST /",
  "match-request.routes.ts GET /mine",
  "match-request.routes.ts GET /inbox",
  "match-request.routes.ts GET /:id",
  "match-request.routes.ts POST /:id/mayor-response",
  "match-request.routes.ts POST /:id/foxer-response",
  "match-request.routes.ts POST /:id/cancel",
  "match-request.routes.ts POST /:id/pay",
  // Quotations (api#526): MatchRequestSvc answers 404 to anyone who isn't the
  // request's Foxer (send) or its Citizen (accept, decline).
  "match-request.routes.ts POST /:id/quote",
  "match-request.routes.ts POST /:id/quote/accept",
  "match-request.routes.ts POST /:id/quote/decline",
  // Rewards & Wallet (Phase 2): self-service wallet overview, catalog browsing,
  // and coin redemption scoped to caller's own balance and passport
  "reward.routes.ts GET /me",
  "reward.routes.ts GET /catalog",
  "reward.routes.ts POST /redeem",
  // Token perks (api#389): the signed-in person lists perks, redeems one for
  // their own booking, reads their own redemptions and live code. Scoped to the
  // caller in the service.
  "perk.routes.ts GET /",
  "perk.routes.ts GET /mine",
  "perk.routes.ts GET /redemptions/:id/code",
  "perk.routes.ts GET /:id",
  "perk.routes.ts POST /:id/redeem",
  // Token perks, host and venue side (api#392): ownership of the event or
  // venue, and the same check-in rights as a ticket scan, are checked in the
  // service.
  "perk.routes.ts POST /",
  "perk.routes.ts GET /offered",
  "perk.routes.ts POST /check",
  "perk.routes.ts POST /redemptions/:id/use",
  "perk.routes.ts POST /:id/take-down",
  // Onboarding: the signed-in user records and reads their own tour steps.
  "onboarding.routes.ts GET /",
  "onboarding.routes.ts POST /:step",
  // Review helpful votes (§9.3): any signed-in citizen can toggle their own
  // helpful vote on a review; ReviewSvc.toggleHelpfulVote blocks self-voting.
  "review.routes.ts POST /:id/helpful",
  // Post views (app#303): the signed-in user records only their own views,
  // keyed by the session user id. FeedRepo.recordViews skips the caller's own
  // posts and posts they can't see; rate limited per account.
  "feed.routes.ts POST /views",
  // Comment reactions (api#427): the signed-in user sets only their own
  // reaction, keyed by the session user id. FeedService.setCommentReaction
  // checks the comment belongs to the post and the caller can see the post.
  "feed.routes.ts POST /:id/comments/:commentId/reaction",
]);

const BANNED_GUARDS = ["requireRole", "requireAdmin", "requireHost"];
const VERBS = ["get", "post", "put", "patch", "delete"];

function stripComments(src) {
  // RBAC-PLAN.md Phase 4 item 3's own lesson: strip comments before matching,
  // or a comment that mentions `requireRole` (like this file's own docblock)
  // trips the ban it is explaining.
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

/** Find the text of every balanced-paren call to `router.<verb>(` or `router.use(`. */
function extractRouterCalls(src) {
  const calls = [];
  const callStart = /router\.(use|get|post|put|patch|delete)\s*\(/g;
  let match;
  while ((match = callStart.exec(src)) !== null) {
    const verb = match[1];
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    while (i < src.length && depth > 0) {
      if (src[i] === "(") depth++;
      else if (src[i] === ")") depth--;
      i++;
    }
    calls.push({ verb, args: src.slice(start, i - 1) });
  }
  return calls;
}

function firstStringLiteral(args) {
  const m = args.match(/^\s*["'`]([^"'`]*)["'`]/);
  return m ? m[1] : null;
}

function scanFile(file) {
  const raw = fs.readFileSync(file, "utf8");
  const src = stripComments(raw);
  const rel = path.relative(ROOT_DIR, file).split(path.sep).join("/");

  const bannedHits = [];
  for (const guard of BANNED_GUARDS) {
    if (new RegExp(`\\b${guard}\\s*\\(`).test(src)) bannedHits.push(guard);
  }

  const calls = extractRouterCalls(src);
  let fileWideAuth = false;
  const unguarded = [];

  for (const call of calls) {
    if (call.verb === "use") {
      if (/\bauthenticate\b/.test(call.args)) fileWideAuth = true;
      continue;
    }
    const isAuthed = fileWideAuth || /\bauthenticate\b/.test(call.args);
    if (!isAuthed) continue;
    // `requirePermissionAny([...])` is the same capability check for "any of
    // these" (api#460); it used to be missed and counted as unguarded.
    if (/\brequirePermission(Any)?\s*\(/.test(call.args)) continue;

    const routePath = firstStringLiteral(call.args) ?? "(dynamic path)";
    const key = `${path.basename(file)} ${call.verb.toUpperCase()} ${routePath}`;
    if (ALLOW_LIST.has(key)) continue;
    unguarded.push(key);
  }

  return { rel, bannedHits, unguarded };
}

function main() {
  const files = [];
  for (const mod of fs.readdirSync(ROOT_DIR, { withFileTypes: true })) {
    if (!mod.isDirectory()) continue;
    const dir = path.join(ROOT_DIR, mod.name);
    for (const entry of fs.readdirSync(dir)) {
      if (entry.endsWith(".routes.ts")) files.push(path.join(dir, entry));
    }
  }

  console.log("\x1b[36m🛡️  RBAC guard scan...\x1b[0m");

  let bannedTotal = 0;
  let unguardedTotal = 0;

  for (const file of files) {
    const { rel, bannedHits, unguarded } = scanFile(file);

    for (const guard of bannedHits) {
      bannedTotal++;
      console.error(
        `\x1b[31m[BANNED GUARD]\x1b[0m ${rel} calls ${guard}(...) directly — convert to requirePermission.`,
      );
    }

    for (const key of unguarded) {
      unguardedTotal++;
      console.log(`  \x1b[33m[unguarded]\x1b[0m ${key}`);
    }
  }

  console.log(
    `\nScanned ${files.length} route files. ${bannedTotal} banned-guard hit(s), ${unguardedTotal} authenticated route(s) with no requirePermission and no allow-list entry.`,
  );

  if (bannedTotal > 0) {
    console.error(
      "\x1b[31m✖ Banned role-name guard(s) found in route files — see above.\x1b[0m",
    );
    process.exit(1);
  }

  if (unguardedTotal > MAX_UNGUARDED_ROUTES && !REPORT_ONLY) {
    console.error(
      `\x1b[31m✖ Authenticated route baseline increased: ${unguardedTotal} found, maximum is ${MAX_UNGUARDED_ROUTES}.\x1b[0m`,
    );
    process.exit(1);
  }

  if (unguardedTotal > MAX_UNGUARDED_ROUTES && REPORT_ONLY) {
    console.log(
      "\x1b[33mReport mode: baseline increase is being reported without failing.\x1b[0m",
    );
  }

  console.log("\x1b[32m✅ No banned role-name guards.\x1b[0m");
}

main();
