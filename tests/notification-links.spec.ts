import { describe, it, expect } from "vitest";
import {
  bookingLink,
  bookingsListLink,
  agreementLink,
  invoiceRefundLink,
  linkForNotification,
  partnershipsLink,
  withNotificationLink,
} from "../src/utils/notification-links";

/**
 * app#383: clicking a "Booking confirmed" notification opened the 404 page,
 * because the stored link was `/bookings/:id` and the web app's page is
 * `/booking/:id`. `/partnerships/:id` and `/invoices/:id` had no page either.
 *
 * Every path below is one the web app really serves, so a link that points at
 * nothing fails here instead of in front of a user.
 */

/** The page routes `notificationLink` may send a user to, from `src/app/`. */
const WEB_ROUTES: RegExp[] = [
  /^\/booking\/[^/]+$/, // app/booking/[id]
  /^\/booking$/, // app/booking
  /^\/creator-dashboard\/partnerships$/, // app/creator-dashboard/partnerships
  /^\/creator-dashboard$/, // app/creator-dashboard
  /^\/creator-dashboard\/(venues|assets|services|events)$/, // studio lists
  /^\/creator-dashboard\/events\/[^/]+\/edit$/, // app/creator-dashboard/events/[id]/edit
  /^\/creator-dashboard\/venues\/[^/]+\/edit$/, // app/creator-dashboard/venues/[id]/edit
  /^\/event\/[^/]+$/, // app/event/[eventId]
  /^\/user\/passport$/, // app/user/passport
  /^\/user\/agreements\/[^/]+$/, // app/user/agreements/[id]
  /^\/foxer\/affiliations$/, // app/foxer/affiliations
  /^\/foxer\/marketplace-requests$/, // app/foxer/marketplace-requests
  /^\/foxer\/apply$/, // app/foxer/apply
  /^\/foxer\/resubmit\/[^/]+$/, // app/foxer/resubmit/[id]
  /^\/kyc$/, // app/kyc
];

const isServed = (path: string) => WEB_ROUTES.some((re) => re.test(path));

describe("notification links", () => {
  it("links a booking to the booking page, not /bookings/:id", () => {
    expect(bookingLink("b1")).toBe("/booking/b1");
  });

  it("links to the Foxer's agreement, with an encoded id", () => {
    expect(agreementLink("a1/part")).toBe("/user/agreements/a1%2Fpart");
  });

  it("links a partnership notification to the partnerships dashboard", () => {
    expect(partnershipsLink()).toBe("/creator-dashboard/partnerships");
  });

  it("names the booking when an invoice paid for one", () => {
    expect(invoiceRefundLink({ sourceType: "booking", sourceId: "b9" })).toBe(
      "/booking/b9",
    );
  });

  it("names the partnerships dashboard when an invoice paid a sponsorship", () => {
    expect(
      invoiceRefundLink({ sourceType: "sponsorship", sourceId: "p1" }),
    ).toBe("/creator-dashboard/partnerships");
  });

  it.each([
    "event_asset_transaction",
    "event_service_transaction",
    "event_venue_transaction",
  ] as const)(
    "falls back to the bookings list for a %s invoice line",
    (sourceType) => {
      expect(invoiceRefundLink({ sourceType, sourceId: "t1" })).toBe(
        bookingsListLink(),
      );
    },
  );

  it("only ever produces a path the web app serves", () => {
    const links = [
      bookingLink("b1"),
      partnershipsLink(),
      bookingsListLink(),
      invoiceRefundLink({ sourceType: "booking", sourceId: "b1" }),
      invoiceRefundLink({ sourceType: "sponsorship", sourceId: "p1" }),
      invoiceRefundLink({
        sourceType: "event_venue_transaction",
        sourceId: "t1",
      }),
    ];
    for (const link of links) expect(isServed(link), link).toBe(true);
  });
});

/**
 * api#600: notifications whose senders store only ids get the page their type
 * leads to, on write and when an older row is read.
 */
describe("linkForNotification", () => {
  const cases: [string, Record<string, unknown>, string | null][] = [
    ["FOXER_AGREEMENT_SENT", { agreementId: "a1" }, "/user/agreements/a1"],
    ["FOXER_AGREEMENT_COUNTERSIGNED", { agreementId: "a2" }, "/user/agreements/a2"],
    ["FOXER_AGREEMENT_WITHDRAWN", { agreementId: "a3" }, "/user/agreements/a3"],
    ["FOXER_AGREEMENT_TERMINATED", { agreementId: "a4" }, "/user/agreements/a4"],
    [
      "BOOKING_HOST_DECLINED",
      { bookingId: "b1" },
      "/foxer/marketplace-requests",
    ],
    [
      "EVENT_ITEM_REQUEST",
      { eventId: "e1", bookingId: "b1" },
      "/foxer/marketplace-requests",
    ],
    ["BOOKING_INVITATION_ACCEPTED", { bookingId: "b1" }, "/booking/b1"],
    ["BOOKING_INVITATION_DECLINED", { bookingId: "b1" }, "/booking/b1"],
    ["PACKAGE_INVITE", { packageName: "Gala" }, "/user/passport"],
    ["PACKAGE_INVITE_REMINDER", { templateId: "t1" }, "/user/passport"],
    ["PACKAGE_INVITE_EXPIRED", { templateId: "t1" }, "/user/passport"],
    [
      "PACKAGE_ANSWER",
      { templateId: "t1" },
      "/creator-dashboard/events/t1/edit",
    ],
    [
      "PACKAGE_APPLICATION",
      { templateId: "t1", applicationId: "a1" },
      "/creator-dashboard/events/t1/edit",
    ],
    [
      "PACKAGE_APPLICATION_ANSWERED",
      { templateId: "t1", accepted: true },
      "/event/t1",
    ],
    ["waitlist_spot_available", { templateId: "t1" }, "/event/t1"],
    [
      "venue_affiliation_applied",
      { affiliationId: "a", venueId: "v1" },
      "/creator-dashboard/venues/v1/edit",
    ],
    [
      "venue_affiliation_invited",
      { affiliationId: "a", venueId: "v1" },
      "/foxer/affiliations",
    ],
    [
      "venue_affiliation_revoked",
      { affiliationId: "a", venueId: "v1" },
      "/foxer/affiliations",
    ],
    ["role_request_approved", { requestId: "r1" }, "/creator-dashboard"],
    ["role_request_rejected", { requestId: "r1" }, "/foxer/apply"],
    [
      "role_request_revision_requested",
      { requestId: "r1" },
      "/foxer/resubmit/r1",
    ],
    ["submission_approved", { entity: "venue" }, "/creator-dashboard/venues"],
    ["submission_approved", { entity: "item" }, "/creator-dashboard/assets"],
    [
      "submission_rejected",
      { entity: "service" },
      "/creator-dashboard/services",
    ],
    [
      "submission_rejected",
      { entity: "event template" },
      "/creator-dashboard/events",
    ],
    ["identity_verification_approved", { verificationId: "i" }, "/kyc"],
    ["identity_verification_rejected", { verificationId: "i" }, "/kyc"],
  ];

  it.each(cases)("%s %o leads to %s", (type, metadata, expected) => {
    expect(linkForNotification(type, metadata)).toBe(expected);
  });

  it("only ever produces a path the web app serves", () => {
    for (const [type, metadata] of cases) {
      const link = linkForNotification(type, metadata);
      expect(link && isServed(link), `${type} -> ${link}`).toBe(true);
    }
  });

  it.each([
    // The booking is no longer the removed guest's; the apps explain instead.
    ["PUBLIC_EVENT_REMOVED", { bookingId: "b1" }],
    // Either side of a decision gets these; the ids can't say which page.
    ["venue_affiliation_approved", { venueId: "v1" }],
    ["venue_affiliation_rejected", { venueId: "v1" }],
    ["venue_affiliation_cancelled", { venueId: "v1" }],
    ["PACKAGE_ANSWER", {}],
    // The guest's own invitation notice: no web page by guest id.
    ["BOOKING_INVITATION", { bookingId: "b1", attendeeId: "g1" }],
    ["BOOKING_INVITATION_ACCEPTED", {}],
    ["submission_approved", { entity: "something else" }],
    ["unknown_type", { bookingId: "b1" }],
  ])("leads nowhere for %s %o", (type, metadata) => {
    expect(linkForNotification(type, metadata)).toBeNull();
  });

  it("keeps a stored link, and fills only a missing one", () => {
    const stored = { link: "/booking/b1", templateId: "t1" };
    expect(withNotificationLink("waitlist_spot_available", stored)).toBe(
      stored,
    );
    expect(
      withNotificationLink("waitlist_spot_available", { templateId: "t1" }),
    ).toEqual({ templateId: "t1", link: "/event/t1" });
    expect(withNotificationLink("PUBLIC_EVENT_REMOVED", null)).toBeNull();
  });
});
