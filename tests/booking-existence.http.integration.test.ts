import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

/**
 * api#899: someone with no part in an event booking can't tell it from a
 * missing one on the routes that act on it, nor a guest on its list. The
 * booker and the guest themself still get each route's own answer. Real
 * database; Stripe and notifications are mocked.
 */

vi.mock("stripe", () => ({
  default: class {
    refunds = { create: vi.fn() };
    paymentIntents = { retrieve: vi.fn(), cancel: vi.fn() };
    transfers = { createReversal: vi.fn() };
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const runId = `exist899-${Date.now()}`;
const MISSING = "00000000-0000-4000-8000-000000000899";

describe("event bookings and guests can't be probed (api#899)", () => {
  let client = "";
  let stranger = "";
  let guestUser = "";
  let host = "";
  let admin = "";
  let eventId = "";
  let bookingId = "";
  let attendeeId = "";
  let editRequestId = "";
  let assetId = "";
  let assetBookingId = "";

  const auth = (userId: string) =>
    `Bearer ${createTestToken(
      userId,
      `${userId}@example.com`,
      [],
      userId === admin ? "admin" : "user",
    )}`;

  const call = (
    method: "get" | "post" | "put" | "patch" | "delete",
    url: string,
    as: string,
    body: object = {},
  ) =>
    request(app)
      [method](url)
      .set("Authorization", auth(as))
      .set("Idempotency-Key", `${runId}-${Math.random()}`)
      .send(body);

  beforeAll(async () => {
    [client, stranger, guestUser, host, admin] = await Promise.all(
      ["client", "stranger", "guest", "host", "admin"].map(async (name) => {
        const u = await prisma.user.create({
          data: {
            email: `${runId}-${name}@example.com`,
            password: "pw",
            name,
          },
        });
        return u.id;
      }),
    );
    const start = new Date(Date.now() + 72 * 3_600_000);
    const end = new Date(Date.now() + 76 * 3_600_000);
    const event = await prisma.event.create({
      data: {
        clientId: client,
        // The host runs the event but didn't book it.
        organizerId: host,
        name: "Existence test event",
        description: "desc",
        eventCategory: "corporate",
        startAt: start,
        endAt: end,
        guestCount: 10,
        totalAmount: 0,
      },
    });
    eventId = event.id;
    const booking = await prisma.booking.create({
      data: {
        eventId,
        userId: client,
        guestCount: 10,
        totalAmount: 0,
        status: "pending",
        startAt: start,
        endAt: end,
      },
    });
    bookingId = booking.id;
    const attendee = await prisma.bookingAttendee.create({
      data: {
        bookingId,
        userId: guestUser,
        firstName: "Gia",
        lastName: "Guest",
        email: `${runId}-guest@example.com`,
        invitedAt: new Date(),
      },
    });
    attendeeId = attendee.id;
    // A change request as the app makes them: on a gear booking.
    const asset = await prisma.asset.create({
      data: {
        ownerId: host,
        category: "lighting",
        name: "Existence test light",
        description: "desc",
        price: 100,
        billingRate: "daily",
        status: "available",
      },
    });
    assetId = asset.id;
    const assetBooking = await prisma.assetBooking.create({
      data: {
        assetId,
        userId: client,
        startDate: start,
        endDate: end,
        totalAmount: 100,
      },
    });
    assetBookingId = assetBooking.id;
    const editRequest = await prisma.bookingEditRequest.create({
      data: {
        assetBookingId,
        requestedById: client,
        proposedQuantity: 2,
        currentTotalAmount: 0,
        proposedTotalAmount: 0,
        priceDelta: 0,
        expiresAt: new Date(Date.now() + 24 * 3_600_000),
      },
    });
    editRequestId = editRequest.id;
  });

  afterAll(async () => {
    await prisma.bookingEditRequest.deleteMany({ where: { assetBookingId } });
    await prisma.assetBooking.deleteMany({ where: { id: assetBookingId } });
    await prisma.asset.deleteMany({ where: { id: assetId } });
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.booking.deleteMany({ where: { id: bookingId } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.user.deleteMany({
      where: { id: { in: [client, stranger, guestUser, host, admin] } },
    });
  });

  const guest = {
    firstName: "Paz",
    lastName: "Probe",
    email: `${runId}-probe@example.com`,
  };

  it.each([
    ["post", "/cancel/check", {}],
    ["post", "/cancel", {}],
    ["post", "/decline", {}],
    ["post", "/finalize", {}],
    ["post", "/reopen-guests", {}],
    ["post", "/attendees", guest],
    ["put", "/attendees", { attendees: [guest] }],
    [
      "post",
      "/confirm",
      { amount: 100, transactionId: "pi_899", method: "card" },
    ],
    ["post", "/items", { kind: "asset", assetId: "x", quantity: 1 }],
    ["patch", "/status", { status: "completed" }],
    ["patch", "/confirm-arrival", {}],
  ] as const)(
    "answers a stranger as if the booking didn't exist: %s %s",
    async (method, path, body) => {
      const missing = await call(
        method,
        `/api/v1/bookings/${MISSING}${path}`,
        stranger,
        body,
      );
      expect(missing.status).toBe(404);
      const res = await call(
        method,
        `/api/v1/bookings/${bookingId}${path}`,
        stranger,
        body,
      );
      expect(res.status).toBe(missing.status);
      expect(res.body).toEqual(missing.body);
    },
  );

  it("lets the booker through to the route's own answer", async () => {
    const res = await call(
      "post",
      `/api/v1/bookings/${bookingId}/cancel/check`,
      client,
    );
    expect(res.status).not.toBe(404);
  });

  it.each([
    ["delete", ""],
    ["post", "/invitation/resend"],
  ] as const)(
    "answers a stranger as if the guest didn't exist: %s attendees/:id%s",
    async (method, path) => {
      const missing = await call(
        method,
        `/api/v1/bookings/attendees/${MISSING}${path}`,
        stranger,
      );
      expect(missing.status).toBe(404);
      const res = await call(
        method,
        `/api/v1/bookings/attendees/${attendeeId}${path}`,
        stranger,
      );
      expect(res.status).toBe(missing.status);
      expect(res.body).toEqual(missing.body);
      expect(
        await prisma.bookingAttendee.findUnique({ where: { id: attendeeId } }),
      ).toMatchObject({ inviteStatus: "pending" });
    },
  );

  it.each([
    ["delete", ""],
    ["post", "/invitation/resend"],
  ] as const)(
    "still tells the guest themself they can't: %s attendees/:id%s",
    async (method, path) => {
      const res = await call(
        method,
        `/api/v1/bookings/attendees/${attendeeId}${path}`,
        guestUser,
      );
      expect(res.status).toBe(403);
    },
  );

  it("lets the event's host, who didn't book it, through to decline", async () => {
    const res = await call(
      "post",
      `/api/v1/bookings/${bookingId}/decline`,
      host,
    );
    expect(res.status).not.toBe(404);
  });

  it("lets an admin through to confirm a payment", async () => {
    const res = await call(
      "post",
      `/api/v1/bookings/${bookingId}/confirm`,
      admin,
      {
        amount: 100,
        transactionId: "pi_899",
        method: "card",
      },
    );
    expect(res.status).not.toBe(404);
  });

  it("tells the event's host, who can see the guest, they can't remove one", async () => {
    const res = await call(
      "delete",
      `/api/v1/bookings/attendees/${attendeeId}`,
      host,
    );
    expect(res.status).toBe(403);
    expect(
      await prisma.bookingAttendee.findUnique({ where: { id: attendeeId } }),
    ).toMatchObject({ inviteStatus: "pending" });
  });

  it.each([
    [
      "post",
      "/api/v1/payments/create-intent",
      (id: string) => ({ bookingId: id, amount: 100 }),
    ],
    [
      "post",
      "/api/v1/reviews/create",
      (id: string) => ({ bookingId: id, rating: 5, comment: "Lovely evening" }),
    ],
    [
      "post",
      "/api/v1/booking-edit-requests/preview",
      (id: string) => ({
        bookingKind: "booking",
        bookingId: id,
        proposedGuestCount: 5,
      }),
    ],
    [
      "post",
      "/api/v1/booking-edit-requests",
      (id: string) => ({
        bookingKind: "booking",
        bookingId: id,
        proposedGuestCount: 5,
      }),
    ],
  ] as const)(
    "answers a stranger as if the booking didn't exist: %s %s",
    async (method, url, body) => {
      const missing = await call(method, url, stranger, body(MISSING));
      expect(missing.status).toBeGreaterThanOrEqual(400);
      const res = await call(method, url, stranger, body(bookingId));
      expect(res.status).toBe(missing.status);
      expect(res.body).toEqual(missing.body);
    },
  );

  // The change-request routes send a failure's own status and code (api#912),
  // so the side check must come before anything that could raise one.
  it.each([
    ["patch", "approve"],
    ["patch", "decline"],
    ["patch", "withdraw"],
    ["post", "confirm-delta-payment"],
  ] as const)(
    "answers a stranger as if the change request didn't exist: %s %s",
    async (method, action) => {
      const ask = (id: string) =>
        call(method, `/api/v1/booking-edit-requests/${id}/${action}`, stranger);
      const missing = await ask(MISSING);
      expect(missing.status).toBeGreaterThanOrEqual(400);
      const res = await ask(editRequestId);
      expect(res.status).toBe(missing.status);
      expect(res.body).toEqual(missing.body);
      // Nothing about the request changed.
      expect(
        await prisma.bookingEditRequest.findUnique({
          where: { id: editRequestId },
        }),
      ).toMatchObject({ status: "pending", respondedAt: null });
    },
  );

  it("answers a stranger's breakdown as if the booking didn't exist", async () => {
    const ask = (id: string) =>
      call(
        "get",
        `/api/v1/booking-edit-requests/breakdown?bookingKind=booking&bookingId=${id}`,
        stranger,
      );
    const missing = await ask(MISSING);
    const res = await ask(bookingId);
    expect(res.status).toBe(missing.status);
    expect(res.body).toEqual(missing.body);
  });
});
