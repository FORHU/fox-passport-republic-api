import { beforeEach, describe, expect, it, vi } from "vitest";

const { prisma } = vi.hoisted(() => ({
  prisma: {
    service: { findMany: vi.fn() },
    asset: { findMany: vi.fn() },
    venue: { findMany: vi.fn() },
    review: { groupBy: vi.fn() },
  },
}));

vi.mock("../src/utils/prisma", () => ({ prisma }));

import UsersRepo from "../src/modules/users/users.repository";

describe("Foxer list ratings", () => {
  beforeEach(() => vi.clearAllMocks());

  it("aggregates every listing in constant batched queries, not just preview listings", async () => {
    prisma.service.findMany.mockResolvedValue([
      { id: "service-preview", ownerId: "foxer-1" },
      { id: "service-older", ownerId: "foxer-1" },
    ]);
    prisma.asset.findMany.mockResolvedValue([
      { id: "asset-1", ownerId: "foxer-1" },
    ]);
    prisma.venue.findMany.mockResolvedValue([
      { id: "venue-1", mayorId: "foxer-2" },
    ]);
    prisma.review.groupBy.mockResolvedValue([
      { entityId: "service-preview", _avg: { rating: 5 }, _count: { id: 2 } },
      { entityId: "service-older", _avg: { rating: 3 }, _count: { id: 1 } },
      { entityId: "venue-1", _avg: { rating: 4 }, _count: { id: 1 } },
    ]);

    const result = await UsersRepo.attachFoxerListRatings([
      {
        id: "foxer-1",
        services: [{ id: "service-preview" }],
        assets: [],
        venues: [],
      },
      { id: "foxer-2", services: [], assets: [], venues: [{ id: "venue-1" }] },
      { id: "foxer-3", services: [], assets: [], venues: [] },
    ]);

    expect(
      result.map(({ avgRating, reviewCount }) => ({ avgRating, reviewCount })),
    ).toEqual([
      { avgRating: 13 / 3, reviewCount: 3 },
      { avgRating: 4, reviewCount: 1 },
      { avgRating: null, reviewCount: 0 },
    ]);
    expect(prisma.service.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.asset.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.venue.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.review.groupBy).toHaveBeenCalledTimes(1);
    expect(prisma.review.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          entityId: {
            in: expect.arrayContaining(["service-older", "asset-1"]),
          },
        },
      }),
    );
  });

  it("does not query for ratings when the list is empty", async () => {
    await expect(UsersRepo.attachFoxerListRatings([])).resolves.toEqual([]);
    expect(prisma.review.groupBy).not.toHaveBeenCalled();
  });
});
