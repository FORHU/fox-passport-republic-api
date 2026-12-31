import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * A package's booking windows on both booking paths (api#675). Before the
 * public date only a Citizen whose identity an admin verified can book, and
 * only from the priority date. A refused booking leaves no Event, reservation
 * or payment behind. The retired `early_bird` / `priority_access` perks open
 * nothing, and the window never changes how a booking is paid.
 */

const repo = vi.hoisted(() => ({
  cancel: vi.fn(async () => ({})),
  create: vi.fn(async () => ({ id: "b1" })),
}));
vi.mock("../src/modules/booking/booking.repository", () => ({ default: repo }));

const eventRepo = vi.hoisted(() => ({
  createFromTemplate: vi.fn(async () => ({ id: "e1" })),
  createEscrowTransactions: vi.fn(async () => ({})),
}));
vi.mock("../src/modules/event/event.repository", () => ({
  default: eventRepo,
}));

const eventRequests = vi.hoisted(() => ({
  findById: vi.fn(),
  hasVenue: vi.fn(async () => true),
}));
vi.mock("../src/modules/event-request/event-request.repository", () => ({
  default: eventRequests,
}));

const templates = vi.hoisted(() => ({
  getPublicTemplateWithItemOwners: vi.fn(),
  ownerCommissionPct: vi.fn(() => 10),
}));
vi.mock("../src/modules/event-template/event-template.service", () => ({
  default: templates,
}));

const pricing = vi.hoisted(() => ({ calculatePackageBreakdown: vi.fn() }));
vi.mock("../src/modules/pricing/pricing.service", () => ({
  default: pricing,
}));

const availability = vi.hoisted(() => ({ reserve: vi.fn() }));
vi.mock("../src/modules/availability/availability.service", () => ({
  default: availability,
}));

// Every user here has a verified email; `identityVerifiedAt` is what differs.
const users = vi.hoisted(
  () => new Map<string, { identityVerifiedAt: Date | null }>(),
);
const userLookup = vi.hoisted(() =>
  vi.fn(async ({ where }: { where: { id: string } }) => {
    const u = users.get(where.id);
    return u ? { id: where.id, isEmailVerified: true, ...u } : null;
  }),
);
/** Reads of a user's identity status; other user reads (the confirmation email's) don't count. */
const identityLookups = () =>
  userLookup.mock.calls.filter(
    ([args]) =>
      (args as { select?: Record<string, unknown> }).select?.identityVerifiedAt,
  );
vi.mock("../src/utils/prisma", () => ({
  prisma: {
    // The re-read of the lines a booking commits (D5): no Supplier has left.
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({ $queryRaw: async () => [] }),
    foxerUnavailability: { findMany: async () => [] },
    user: { findUnique: userLookup },
  },
}));

// A legacy perk holder: if anything still asked, the answer would be yes.
const passport = vi.hoisted(() => ({
  hasPerk: vi.fn(async () => true),
  awardXP: vi.fn(async () => undefined),
}));
vi.mock("../src/modules/passport/passport.service", () => ({
  default: passport,
}));

vi.mock("../src/infrastructure/socket/invalidate", () => ({
  announceToUser: vi.fn(),
  announceToAdmins: vi.fn(),
  announceAdminQueueChanged: vi.fn(),
  announceBookingChanged: vi.fn(),
}));
vi.mock("../src/modules/payout/payout.service", () => ({ default: class {} }));
const payment = vi.hoisted(() => ({ createPayment: vi.fn() }));
vi.mock("../src/modules/payment/payment.service", () => ({
  default: payment,
}));

import BookingSvc from "../src/modules/booking/booking.service";
import { AvailabilityConflictError } from "../src/modules/availability/availability.types";

const PRIORITY = new Date("2027-03-01T00:00:00Z");
const PUBLIC = new Date("2027-03-08T00:00:00Z");
const IN_PRIORITY = new Date("2027-03-04T12:00:00Z");
const BEFORE_PRIORITY = new Date("2027-02-20T00:00:00Z");
const AFTER_PUBLIC = new Date("2027-03-09T00:00:00Z");

const TEMPLATE = {
  id: "t1",
  ownerId: "foxer",
  name: "Fiesta Birthday",
  maxAttendees: null,
  priorityOpenAt: PRIORITY,
  publicOpenAt: PUBLIC,
  templateAssets: [
    { id: "ta1", assetId: "a1", asset: { ownerId: "o1" }, quantity: 1 },
  ],
  templateServices: [],
  templateVenues: [
    {
      id: "tv1",
      venueId: "v1",
      venue: { mayorId: "m1", status: "available" },
      matched: true,
    },
  ],
};

const withWindow = (window: {
  priorityOpenAt?: Date | null;
  publicOpenAt?: Date | null;
}) =>
  templates.getPublicTemplateWithItemOwners.mockResolvedValue({
    ...structuredClone(TEMPLATE),
    ...window,
  });

const book = (userId: string) =>
  BookingSvc.bookFromTemplate({
    userId,
    templateId: "t1",
    guestCount: 10,
    startAt: new Date("2027-06-01T10:00:00Z"),
    endAt: new Date("2027-06-01T22:00:00Z"),
  });

const NOT_OPEN = { status: 403, code: "BOOKING_NOT_OPEN" };

let createBooking: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(IN_PRIORITY);
  users.clear();
  users.set("verified", { identityVerifiedAt: new Date("2026-10-01") });
  users.set("unverified", { identityVerifiedAt: null });
  withWindow({});
  pricing.calculatePackageBreakdown.mockResolvedValue({
    lines: [
      {
        kind: "asset",
        itemId: "ta1",
        category: null,
        quantity: 1,
        unitPrice: 1000,
        price: 1000,
        commissionPct: 10,
        commission: 100,
        platformFeePct: 5,
        platformFee: 50,
        processingFeePct: 3,
        processingFee: 30,
        lineTotal: 1180,
      },
    ],
    itemsTotal: 1000,
    commissionTotal: 100,
    platformFee: 50,
    processingFee: 30,
    total: 1180,
    estimatedTotal: 1180,
    currency: "PHP",
  });
  availability.reserve.mockResolvedValue(undefined);
  repo.create.mockResolvedValue({ id: "b1" } as never);
  createBooking = vi
    .spyOn(BookingSvc, "createBooking")
    .mockResolvedValue({ id: "b1" } as never);
  vi.spyOn(BookingSvc, "invalidateCaches").mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

const nothingCreated = () => {
  expect(eventRepo.createFromTemplate).not.toHaveBeenCalled();
  expect(availability.reserve).not.toHaveBeenCalled();
  expect(eventRepo.createEscrowTransactions).not.toHaveBeenCalled();
  expect(repo.create).not.toHaveBeenCalled();
  expect(payment.createPayment).not.toHaveBeenCalled();
};

describe("bookFromTemplate with booking windows", () => {
  it("lets a verified Citizen book in the priority window, priced and paid as usual", async () => {
    await expect(book("verified")).resolves.toMatchObject({
      booking: { id: "b1" },
    });
    expect(eventRepo.createFromTemplate).toHaveBeenCalled();
    // Same amount the breakdown gives: priority never changes payment.
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ totalAmount: 1180 }),
      expect.anything(),
    );
  });

  it("refuses an unverified Citizen in the priority window before creating anything", async () => {
    await expect(book("unverified")).rejects.toMatchObject({
      ...NOT_OPEN,
      message: expect.stringMatching(/verified ID now/),
    });
    nothingCreated();
  });

  it("refuses everyone before the priority date, with nothing created", async () => {
    vi.setSystemTime(BEFORE_PRIORITY);
    for (const user of ["verified", "unverified"]) {
      await expect(book(user)).rejects.toMatchObject(NOT_OPEN);
    }
    nothingCreated();
  });

  it("lets everyone book from the public date", async () => {
    vi.setSystemTime(AFTER_PUBLIC);
    await expect(book("unverified")).resolves.toMatchObject({
      booking: { id: "b1" },
    });
    await expect(book("verified")).resolves.toMatchObject({
      booking: { id: "b1" },
    });
    // Nothing to decide, so no one's identity is read.
    expect(identityLookups()).toHaveLength(0);
  });

  it("books a package with no window as before, without reading the user", async () => {
    withWindow({ priorityOpenAt: null, publicOpenAt: null });
    await expect(book("unverified")).resolves.toMatchObject({
      booking: { id: "b1" },
    });
    expect(identityLookups()).toHaveLength(0);
  });

  it("refuses a legacy early_bird / priority_access holder without a verified identity", async () => {
    await expect(book("unverified")).rejects.toMatchObject(NOT_OPEN);
    expect(passport.hasPerk).not.toHaveBeenCalled();
    nothingCreated();
  });

  it("still lets only one of two priority bookings take the last slot", async () => {
    availability.reserve
      .mockResolvedValueOnce(undefined) // first booking reserves the venue
      .mockRejectedValueOnce(
        new AvailabilityConflictError(
          "Venue v1 is not available for the requested date range",
          "venue",
          "v1",
        ),
      ); // second booking loses under the lock
    users.set("verified2", { identityVerifiedAt: new Date("2026-11-01") });

    await expect(book("verified")).resolves.toMatchObject({
      booking: { id: "b1" },
    });
    await expect(book("verified2")).rejects.toMatchObject({ status: 409 });
    expect(repo.create).toHaveBeenCalledTimes(1);
    expect(payment.createPayment).toHaveBeenCalledTimes(1);
  });
});

describe("createBooking for an event from a package", () => {
  beforeEach(() => {
    createBooking.mockRestore();
  });

  const event = (clientId: string) => ({
    id: "e1",
    clientId,
    template: { ...structuredClone(TEMPLATE) },
  });

  const bookEvent = (userId: string) =>
    BookingSvc.createBooking({ userId, eventId: "e1", guestCount: 1 } as never);

  it("refuses an unverified Citizen in the priority window, the early_bird check it replaces gone", async () => {
    eventRequests.findById.mockResolvedValue(event("unverified"));
    await expect(bookEvent("unverified")).rejects.toMatchObject(NOT_OPEN);
    expect(passport.hasPerk).not.toHaveBeenCalled();
    expect(payment.createPayment).not.toHaveBeenCalled();
  });

  it("lets a verified Citizen past the window in the priority window", async () => {
    eventRequests.findById.mockResolvedValue(event("verified"));
    // Whatever happens next in this stubbed setup, it isn't the window.
    const outcome = await bookEvent("verified").catch((e) => e);
    expect(outcome?.code).not.toBe("BOOKING_NOT_OPEN");
  });
});
