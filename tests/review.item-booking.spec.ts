import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * api#886: a citizen who rented gear or booked a service straight from its
 * listing can review it, under the same rules as an event booking: their own,
 * over, not reviewed yet, and about the listing or its Provider.
 */

const db = vi.hoisted(() => ({
  booking: { findUnique: vi.fn() },
  assetBooking: { findUnique: vi.fn() },
  serviceBooking: { findUnique: vi.fn() },
  review: { findFirst: vi.fn(async () => null) },
}));
vi.mock("../src/utils/prisma", () => ({ prisma: db }));

const repo = vi.hoisted(() => ({
  createReview: vi.fn(async () => ({ id: "r1", rating: 5 })),
}));
vi.mock("../src/modules/review/review.repository", () => ({ default: repo }));

const bookingRepo = vi.hoisted(() => ({
  setHasReview: vi.fn(async () => ({})),
}));
vi.mock("../src/modules/booking/booking.repository", () => ({
  default: bookingRepo,
}));

vi.mock("../src/utils/redis.util", () => ({
  default: { getClient: () => null },
}));

import ReviewSvc from "../src/modules/review/review.service";

const PAST = new Date(Date.now() - 86_400_000);
const FUTURE = new Date(Date.now() + 86_400_000);

function gear(over: Record<string, unknown> = {}) {
  return {
    userId: "u1",
    status: "completed",
    endDate: FUTURE,
    asset: { id: "asset1", ownerId: "owner1" },
    ...over,
  };
}

function service(over: Record<string, unknown> = {}) {
  return {
    userId: "u1",
    status: "confirmed",
    scheduledDate: PAST,
    endDate: null,
    service: { id: "svc1", ownerId: "owner2" },
    ...over,
  };
}

const GEAR = {
  userId: "u1",
  assetBookingId: "ab1",
  entityId: "",
  entityType: "",
  rating: 5,
};

beforeEach(() => {
  vi.clearAllMocks();
  db.assetBooking.findUnique.mockResolvedValue(gear());
  db.serviceBooking.findUnique.mockResolvedValue(service());
  db.review.findFirst.mockResolvedValue(null);
});

describe("reviewing gear", () => {
  it("reviews the listing when no target is named, linked to the gear booking", async () => {
    await ReviewSvc.createReview({ ...GEAR });
    expect(repo.createReview).toHaveBeenCalledWith(
      expect.objectContaining({
        assetBookingId: "ab1",
        bookingId: undefined,
        serviceBookingId: undefined,
        entityId: "asset1",
        entityType: "asset",
      }),
    );
    expect(db.booking.findUnique).not.toHaveBeenCalled();
    expect(bookingRepo.setHasReview).not.toHaveBeenCalled();
  });

  it("can be about the Provider", async () => {
    await ReviewSvc.createReview({
      ...GEAR,
      entityId: "owner1",
      entityType: "foxer",
    });
    expect(repo.createReview).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: "owner1", entityType: "foxer" }),
    );
  });

  it("refuses another listing or another Foxer", async () => {
    await expect(
      ReviewSvc.createReview({
        ...GEAR,
        entityId: "asset2",
        entityType: "asset",
      }),
    ).rejects.toThrow(/listing or the Provider/);
    await expect(
      ReviewSvc.createReview({ ...GEAR, entityId: "x", entityType: "foxer" }),
    ).rejects.toThrow(/listing or the Provider/);
    await expect(
      ReviewSvc.createReview({
        ...GEAR,
        entityId: "asset1",
        entityType: "venue",
      }),
    ).rejects.toThrow(/listing or the Provider/);
    expect(repo.createReview).not.toHaveBeenCalled();
  });

  // api#899: answered like an unknown booking, so it reveals nothing.
  it("refuses someone else's booking as if it didn't exist", async () => {
    db.assetBooking.findUnique.mockResolvedValue(gear({ userId: "u2" }));
    await expect(ReviewSvc.createReview({ ...GEAR })).rejects.toThrow(
      /^Booking not found$/,
    );
  });

  it("refuses an unknown booking", async () => {
    db.assetBooking.findUnique.mockResolvedValue(null);
    await expect(ReviewSvc.createReview({ ...GEAR })).rejects.toThrow(
      /Booking not found/,
    );
  });

  it.each(["pending", "cancelled", "disputed"])(
    "refuses a %s booking, even once its days are over",
    async (status) => {
      db.assetBooking.findUnique.mockResolvedValue(
        gear({ status, endDate: PAST }),
      );
      await expect(ReviewSvc.createReview({ ...GEAR })).rejects.toThrow(
        /pending, cancelled or disputed/,
      );
    },
  );

  it("refuses one still under way", async () => {
    db.assetBooking.findUnique.mockResolvedValue(
      gear({ status: "active", endDate: FUTURE }),
    );
    await expect(ReviewSvc.createReview({ ...GEAR })).rejects.toThrow(
      /only allowed after/,
    );
  });

  it("accepts a paid one whose last day has passed", async () => {
    db.assetBooking.findUnique.mockResolvedValue(
      gear({ status: "confirmed", endDate: PAST }),
    );
    await ReviewSvc.createReview({ ...GEAR });
    expect(repo.createReview).toHaveBeenCalled();
  });

  it("refuses a second review of the same booking", async () => {
    db.review.findFirst.mockResolvedValue({ id: "r0" } as never);
    await expect(ReviewSvc.createReview({ ...GEAR })).rejects.toThrow(
      /already exists/,
    );
    expect(db.review.findFirst).toHaveBeenCalledWith({
      where: { assetBookingId: "ab1" },
    });
  });
});

describe("reviewing a service", () => {
  const SVC = { ...GEAR, assetBookingId: undefined, serviceBookingId: "sb1" };

  it("reviews the service once its day has passed", async () => {
    await ReviewSvc.createReview({ ...SVC });
    expect(repo.createReview).toHaveBeenCalledWith(
      expect.objectContaining({
        serviceBookingId: "sb1",
        entityId: "svc1",
        entityType: "service",
      }),
    );
    expect(db.review.findFirst).toHaveBeenCalledWith({
      where: { serviceBookingId: "sb1" },
    });
  });

  it("waits for a service day still ahead", async () => {
    db.serviceBooking.findUnique.mockResolvedValue(
      service({ scheduledDate: FUTURE }),
    );
    await expect(ReviewSvc.createReview({ ...SVC })).rejects.toThrow(
      /only allowed after/,
    );
  });
});

describe("which booking a review names", () => {
  it("refuses two bookings at once", async () => {
    await expect(
      ReviewSvc.createReview({ ...GEAR, serviceBookingId: "sb1" }),
    ).rejects.toThrow(/one booking only/);
    await expect(
      ReviewSvc.createReview({ ...GEAR, bookingId: "b1" }),
    ).rejects.toThrow(/one booking only/);
    expect(repo.createReview).not.toHaveBeenCalled();
  });

  it("still requires one", async () => {
    await expect(
      ReviewSvc.createReview({ ...GEAR, assetBookingId: undefined }),
    ).rejects.toThrow(/bookingId is required/);
  });
});
