import type { InvoiceSourceType } from "@prisma/client";

/**
 * Where a notification sends the user, as an app-relative path stored in
 * `notifications.metadata.link`. The web app and the mobile app follow it as
 * written, so every path here has to be a route the web app really has
 * (app#383: `/bookings/:id`, `/partnerships/:id` and `/invoices/:id` were not,
 * and opened the 404 page).
 *
 * Keep the shapes in this one file instead of writing a template string at each
 * `NotificationService.create` call.
 */

/** The booking page. Guests and hosts share it (`/host/bookings/:id` redirects here). */
export const bookingLink = (bookingId: string): string =>
  `/booking/${bookingId}`;

/**
 * The partnerships dashboard. It lists proposals and has no page per proposal,
 * so a sponsorship notification lands on the list.
 */
export const partnershipsLink = (): string => "/creator-dashboard/partnerships";

/** The user's bookings. Used when an invoice names nothing more specific. */
export const bookingsListLink = (): string => "/booking";

/**
 * Where a refund of an invoice line leads. The web app has no invoice page, so
 * the link names the thing the invoice paid for: the booking, or the
 * sponsorship. Any other source (an Event's per-supplier lines have no page of
 * their own) falls back to the bookings list.
 */
export function invoiceRefundLink(item: {
  sourceType: InvoiceSourceType;
  sourceId: string;
}): string {
  switch (item.sourceType) {
    case "booking":
      return bookingLink(item.sourceId);
    case "sponsorship":
      return partnershipsLink();
    default:
      return bookingsListLink();
  }
}

/**
 * A Supplier's requests and bookings (Marketplace Requests), where they
 * confirm, reject or decline a line on a booked event.
 */
export const providerRequestsLink = (): string => "/foxer/marketplace-requests";

/** A package's page for its Event Foxer: lines, Suppliers' answers, applications. */
export const packageEditLink = (templateId: string): string =>
  `/creator-dashboard/events/${templateId}/edit`;

/** The public page of an event package, where it is booked. */
export const eventPageLink = (templateId: string): string =>
  `/event/${templateId}`;

/** The Passport, which opens on Matches: a Supplier's incoming package requests. */
export const passportLink = (): string => "/user/passport";

/** An Event Foxer's affiliations with venues (applications and invitations). */
export const affiliationsLink = (): string => "/foxer/affiliations";

/** A venue's edit page, where its mayor answers affiliations. */
export const venueEditLink = (venueId: string): string =>
  `/creator-dashboard/venues/${venueId}/edit`;

/** The ID check and its Verified badge. */
export const verificationLink = (): string => "/kyc";

/** A Foxer's own agreement, which can also be opened before role activation. */
export const agreementLink = (agreementId: string): string =>
  `/user/agreements/${encodeURIComponent(agreementId)}`;

/** Where an applicant fixes the documents an admin flagged. */
export const roleResubmitLink = (requestId: string): string =>
  `/foxer/resubmit/${requestId}`;

/** Where a role is applied for (again). */
export const roleApplyLink = (): string => "/foxer/apply";

/** The studio home a new role opens. */
export const creatorDashboardLink = (): string => "/creator-dashboard";

/** The studio list for a listing an admin decided on, by `notifyDecision`'s noun. */
const SUBMISSION_LISTS: Record<string, string> = {
  venue: "/creator-dashboard/venues",
  item: "/creator-dashboard/assets",
  service: "/creator-dashboard/services",
  "event template": "/creator-dashboard/events",
  event: "/creator-dashboard/events",
};

export const submissionListLink = (entity: string): string | null =>
  SUBMISSION_LISTS[entity] ?? null;

const id = (metadata: Record<string, unknown>, key: string): string | null => {
  const value = metadata[key];
  return typeof value === "string" && value.length > 0 ? value : null;
};

/**
 * The link a notification of `type` leads to, worked out from the ids in its
 * metadata, for notifications whose sender stores none (api#600). Used when a
 * notification is written without a link, and when one from before this was
 * read. Null when there is no page to open, or when the ids can't say which
 * page (a venue affiliation decision reaches either side).
 *
 * A guest taken off a public event (`PUBLIC_EVENT_REMOVED`) has nowhere to go
 * on purpose: the booking is no longer theirs. The apps explain that instead.
 */
export function linkForNotification(
  type: string,
  metadata: Record<string, unknown> | null | undefined,
): string | null {
  const m = metadata ?? {};
  const templateId = id(m, "templateId");
  switch (type) {
    case "FOXER_AGREEMENT_SENT":
    case "FOXER_AGREEMENT_COUNTERSIGNED":
    case "FOXER_AGREEMENT_WITHDRAWN":
    case "FOXER_AGREEMENT_TERMINATED":
    case "FOXER_AGREEMENT_EXPIRED":
    case "FOXER_AGREEMENT_SIGNING_DEADLINE_MISSED":
    case "FOXER_AGREEMENT_REPLACED": {
      const agreementId = id(m, "agreementId");
      return agreementId ? agreementLink(agreementId) : null;
    }
    // Sent to the Suppliers; the guest's copy stores the booking link.
    case "BOOKING_HOST_DECLINED":
    case "EVENT_ITEM_REQUEST":
    // A Supplier who left a package: the bookings they still owe (D5).
    case "PACKAGE_SUPPLIER_OBLIGATIONS":
      return providerRequestsLink();
    // A guest answered the booker's invitation (api#570): the booking page,
    // where the guest list shows each answer, and each request to use an
    // invitation from another account (api#840). The guest's own "You're invited"
    // notice (BOOKING_INVITATION) has no web page by guest id, so it stays
    // linkless here; the mobile app opens it by the guest id in its metadata.
    case "BOOKING_INVITATION_CLAIM":
    case "BOOKING_INVITATION_ACCEPTED":
    case "BOOKING_INVITATION_DECLINED": {
      const bookingId = id(m, "bookingId");
      return bookingId ? bookingLink(bookingId) : null;
    }
    case "PACKAGE_INVITE":
    case "PACKAGE_INVITE_REMINDER":
    case "PACKAGE_INVITE_EXPIRED":
      return passportLink();
    case "PACKAGE_ANSWER":
    case "PACKAGE_APPLICATION":
      return templateId ? packageEditLink(templateId) : null;
    case "PACKAGE_APPLICATION_ANSWERED":
    case "waitlist_spot_available":
    case "waitlist_hold_ended":
      return templateId ? eventPageLink(templateId) : null;
    case "venue_affiliation_applied": {
      const venueId = id(m, "venueId");
      return venueId ? venueEditLink(venueId) : null;
    }
    case "venue_affiliation_invited":
    case "venue_affiliation_revoked":
      return affiliationsLink();
    case "role_request_approved":
      return creatorDashboardLink();
    case "role_request_rejected":
      return roleApplyLink();
    case "role_request_revision_requested": {
      const requestId = id(m, "requestId");
      return requestId ? roleResubmitLink(requestId) : roleApplyLink();
    }
    case "submission_approved":
    case "submission_rejected": {
      const entity = id(m, "entity");
      return entity ? submissionListLink(entity) : null;
    }
    case "identity_verification_approved":
    case "identity_verification_rejected":
      return verificationLink();
    default:
      return null;
  }
}

/**
 * `metadata` with its `link` filled from {@link linkForNotification} when the
 * sender left it out. A stored link always wins.
 */
export function withNotificationLink(
  type: string,
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (typeof metadata?.link === "string" && metadata.link.length > 0) {
    return metadata;
  }
  const link = linkForNotification(type, metadata);
  return link ? { ...(metadata ?? {}), link } : metadata;
}
