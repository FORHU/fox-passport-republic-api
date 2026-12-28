import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Booking a package reserves everything it takes off the calendar: its gear,
 * its services, and its venue. Venues used to be left off, so two package
 * bookings (or a package and a direct venue booking) could take the same
 * venue on the same night. A clash is a 409 the guest can read, and leaves no
 * open booking behind.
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
const payment = vi.hoisted(() => ({ createPayment: vi.fn(async () => ({})) }));
vi.mock("../src/modules/event/event.repository", () => ({
  default: eventRepo,
}));

const templates = vi.hoisted(() => ({
  getPublicTemplateWithItemOwners: vi.fn(),
  ownerCommissionPct: vi.fn(() => 10),
}));
vi.mock("../src/modules/event-template/event-template.service", () => ({
  default: templates,
}));

// The price breakdown (#264): one priced line per included row. Excluded
// `tv2` has no line.
const line = (itemId: string, price: number) => ({
  kind: "asset",
  itemId,
  category: null,
  quantity: 1,
  unitPrice: price,
  price,
  commissionPct: 10,
  commission: price / 10,
  platformFeePct: 5,
  platformFee: price / 20,
  processingFeePct: 3,
  processingFee: (price * 3) / 100,
  lineTotal: price * 1.18,
});
const pricing = vi.hoisted(() => ({ calculatePackageBreakdown: vi.fn() }));
vi.mock("../src/modules/pricing/pricing.service", () => ({
  default: pricing,
}));

const availability = vi.hoisted(() => ({ reserve: vi.fn() }));
vi.mock("../src/modules/availability/availability.service", () => ({
  default: availability,
}));

vi.mock("../src/utils/prisma", () => ({
  prisma: {
    // The re-read of the lines a booking commits (D5): no Supplier has left.
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({ $queryRaw: async () => [] }),
    // The Event Foxer has no days off.
    foxerUnavailability: { findMany: async () => [] },
  },
}));
vi.mock("../src/infrastructure/socket/invalidate", () => ({
  announceToUser: vi.fn(),
  announceToAdmins: vi.fn(),
  announceAdminQueueChanged: vi.fn(),
  announceBookingChanged: vi.fn(),
}));
vi.mock("../src/modules/payout/payout.service", () => ({ default: class {} }));
vi.mock("../src/modules/payment/payment.service", () => ({
  default: payment,
}));

import BookingSvc from "../src/modules/booking/booking.service";
import { AvailabilityConflictError } from "../src/modules/availability/availability.types";

const TEMPLATE = {
  id: "t1",
  ownerId: "foxer",
  name: "Fiesta Birthday",
  maxAttendees: null,
  templateAssets: [
    { id: "ta1", assetId: "a1", asset: { ownerId: "o1" }, quantity: 2 },
  ],
  templateServices: [
    { id: "ts1", serviceId: "s1", service: { ownerId: "o2" } },
  ],
  templateVenues: [
    {
      id: "tv1",
      venueId: "v1",
      venue: { mayorId: "m1", status: "available" },
      matched: true,
    },
    {
      id: "tv2",
      venueId: "v2",
      venue: { mayorId: "m2", status: "available" },
      matched: true,
    },
  ],
};

const book = () =>
  BookingSvc.bookFromTemplate({
    userId: "guest",
    templateId: "t1",
    guestCount: 50,
    startAt: new Date("2027-06-01T10:00:00Z"),
    endAt: new Date("2027-06-01T22:00:00Z"),
    excludedVenueIds: ["tv2"],
  });

const venueTaken = () =>
  new AvailabilityConflictError(
    "Venue v1 is not available for the requested date range",
    "venue",
    "v1",
  );

beforeEach(() => {
  vi.clearAllMocks();
  templates.getPublicTemplateWithItemOwners.mockResolvedValue(
    structuredClone(TEMPLATE),
  );
  pricing.calculatePackageBreakdown.mockResolvedValue({
    lines: [line("ta1", 3000), line("ts1", 5000), line("tv1", 10000)],
    itemsTotal: 18000,
    commissionTotal: 1800,
    platformFee: 900,
    processingFee: 540,
    total: 21240,
    estimatedTotal: 21240,
    currency: "PHP",
  });
  availability.reserve.mockResolvedValue(undefined);
  repo.create.mockClear();
  payment.createPayment.mockClear();
  vi.spyOn(BookingSvc, "invalidateCaches").mockResolvedValue(undefined);
});

describe("BookingSvc.bookFromTemplate reservations", () => {
  it("reserves the included venue with the gear and services", async () => {
    await book();
    const items = availability.reserve.mock.calls[0][1];
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "asset", itemId: "a1", quantity: 2 }),
        expect.objectContaining({
          kind: "service",
          itemId: "s1",
          eventId: "e1",
        }),
        expect.objectContaining({ kind: "venue", itemId: "v1" }),
      ]),
    );
    // The guest left tv2 out of the package: it holds no date.
    expect(items).not.toContainEqual(
      expect.objectContaining({ kind: "venue", itemId: "v2" }),
    );
    expect(eventRepo.createEscrowTransactions).toHaveBeenCalled();
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        event: { connect: { id: "e1" } },
        user: { connect: { id: "guest" } },
        totalAmount: 21240,
      }),
      expect.anything(),
    );
    expect(payment.createPayment).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "b1", amount: 21240 }),
      expect.anything(),
    );
  });

  it("rolls the Event back with a rejected availability reservation", async () => {
    availability.reserve.mockRejectedValueOnce(venueTaken());
    await expect(book()).rejects.toMatchObject({
      status: 409,
      code: "AVAILABILITY_CONFLICT",
      message: expect.stringMatching(/venue is already booked on those dates/),
    });
    expect(repo.create).not.toHaveBeenCalled();
    expect(eventRepo.createEscrowTransactions).not.toHaveBeenCalled();
    expect(payment.createPayment).not.toHaveBeenCalled();
  });

  it("prices the Event with the breakdown and snapshots each included line (#264 T7/T8)", async () => {
    await book();

    expect(pricing.calculatePackageBreakdown).toHaveBeenCalledWith(
      expect.objectContaining({
        template: expect.objectContaining({ id: "t1" }),
        commissionPct: 10,
        exclusions: expect.objectContaining({ excludedVenueIds: ["tv2"] }),
        eventFoxerId: "foxer",
      }),
    );
    expect(eventRepo.createFromTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        itemsTotal: 18000,
        hostMarkupAmount: 1800,
        platformFeeAmount: 900,
        processingFeeAmount: 540,
        totalAmount: 21240,
        commissionPct: 10,
      }),
      expect.anything(),
    );
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ totalAmount: 21240 }),
      expect.anything(),
    );

    const rows = eventRepo.createEscrowTransactions.mock.calls[0][1];
    expect(rows.assets[0]).toMatchObject({
      agreedPrice: 3000,
      commissionPct: 10,
      commissionAmount: 300,
      platformFeePct: 5,
      platformFeeAmount: 150,
      processingFeeAmount: 90,
      included: true,
    });
    // The excluded venue keeps its old price, has no snapshot, and is never paid.
    const tv2 = rows.venues.find(
      (v: { venueId: string }) => v.venueId === "v2",
    );
    expect(tv2).toMatchObject({ included: false });
    expect(tv2).not.toHaveProperty("commissionAmount");
  });

  it("does not create any booking rows when it loses the locked availability check", async () => {
    availability.reserve.mockRejectedValueOnce(venueTaken());
    await expect(book()).rejects.toMatchObject({ status: 409 });
    expect(repo.create).not.toHaveBeenCalled();
    expect(eventRepo.createEscrowTransactions).not.toHaveBeenCalled();
    expect(payment.createPayment).not.toHaveBeenCalled();
  });
});
