import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * A review belongs to what the booking was for.
 *
 * `createReview` took a sent `targetId`/`targetType` as given and only looked at
 * the booking's venue when no target was sent. So the owner of a finished
 * booking could send any venue, listing or Foxer id in the system and the review
 * was stored against it and shown on that page — a rating planted on a place the
 * reviewer never went.
 *
 * The second half of the same audit entry: `rating` was stored unchecked, so
 * `rating: 6` reached the average, the distribution and the five-star reward.
 *
 * Both are pinned here.
 */

const db = vi.hoisted(() => ({
  booking: {
    findUnique: vi.fn(async () => ({
      id: "b1",
      userId: "u1",
      status: "completed",
      eventId: "e1",
      event: {
        id: "e1",
        organizerId: "f1",
        venueTransactions: [{ venueId: "v1", providerId: "f1" }],
      },
      venueTransactions: [{ venueId: "v1", providerId: "f1" }],
      assetTransactions: [{ assetId: "a1", providerId: "f2" }],
      serviceTransactions: [{ serviceId: "s1", providerId: "f3" }],
    })),
  },
  review: {
    findFirst: vi.fn(async () => null),
    findUnique: vi.fn(async () => null),
  },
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

const BASE = {
  userId: "u1",
  bookingId: "b1",
  rating: 5,
};

beforeEach(() => {
  vi.clearAllMocks();
  db.review.findFirst.mockResolvedValue(null);
});

describe("a review's target comes from its booking", () => {
  it("refuses a target the booking never bought", async () => {
    await expect(
      ReviewSvc.createReview({
        ...BASE,
        entityId: "v-other",
        entityType: "venue",
      }),
    ).rejects.toThrow(/only review the venue, listing or Foxer/i);

    expect(repo.createReview).not.toHaveBeenCalled();
  });

  it("refuses a Foxer the booking never used", async () => {
    await expect(
      ReviewSvc.createReview({
        ...BASE,
        entityId: "f-other",
        entityType: "foxer",
      }),
    ).rejects.toThrow(/only review the venue, listing or Foxer/i);
  });

  it("refuses a target with no type, and a type with no target", async () => {
    await expect(
      ReviewSvc.createReview({ ...BASE, entityId: "v1" }),
    ).rejects.toThrow(/only review the venue, listing or Foxer/i);
    await expect(
      ReviewSvc.createReview({ ...BASE, entityType: "venue" }),
    ).rejects.toThrow(/only review the venue, listing or Foxer/i);
  });

  it("accepts the booking's own venue, listing, service and Foxer", async () => {
    for (const [entityId, entityType] of [
      ["v1", "venue"],
      ["a1", "asset"],
      ["s1", "service"],
      ["f1", "foxer"],
      ["f2", "foxer"],
      ["e1", "event"],
    ]) {
      vi.clearAllMocks();
      db.review.findFirst.mockResolvedValue(null);
      await expect(
        ReviewSvc.createReview({ ...BASE, entityId, entityType }),
      ).resolves.toEqual({ id: "r1", rating: 5 });
    }
  });

  it("still derives the venue when no target is sent", async () => {
    await ReviewSvc.createReview(BASE);

    expect(repo.createReview).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: "v1", entityType: "venue" }),
    );
  });
});

describe("the main rating is checked", () => {
  it.each([0, 6, 2.5, -1])("refuses rating %s", async (rating) => {
    await expect(ReviewSvc.createReview({ ...BASE, rating })).rejects.toThrow(
      /rating must be an integer between 1 and 5/i,
    );
    expect(repo.createReview).not.toHaveBeenCalled();
  });

  it("refuses a missing or blank rating", async () => {
    for (const rating of [undefined, null, ""]) {
      await expect(
        ReviewSvc.createReview({
          ...BASE,
          rating: rating as unknown as number,
        }),
      ).rejects.toThrow(/rating is required/i);
    }
  });

  it("stores the checked value for a valid rating", async () => {
    await ReviewSvc.createReview({ ...BASE, rating: 3 });

    expect(repo.createReview).toHaveBeenCalledWith(
      expect.objectContaining({ rating: 3 }),
    );
  });
});
