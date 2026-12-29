import { beforeEach, describe, expect, it, vi } from "vitest";

const { prisma } = vi.hoisted(() => ({
  prisma: {
    serviceBooking: { aggregate: vi.fn() },
    assetBooking: { aggregate: vi.fn() },
    booking: { aggregate: vi.fn() },
    user: { findUnique: vi.fn() },
    review: { aggregate: vi.fn() },
  },
}));

vi.mock("../src/utils/prisma", () => ({ prisma }));

import UsersRepo from "../src/modules/users/users.repository";

describe("Foxer stats ratings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const aggregate = {
      _count: { id: 0 },
      _sum: { totalAmount: null },
    };
    prisma.serviceBooking.aggregate.mockResolvedValue(aggregate);
    prisma.assetBooking.aggregate.mockResolvedValue(aggregate);
    prisma.booking.aggregate.mockResolvedValue(aggregate);
    prisma.user.findUnique.mockResolvedValue({ services: [], assets: [] });
  });

  it("returns null instead of inventing a five-star rating without reviews", async () => {
    const stats = await UsersRepo.getFoxerStats("foxer-1");

    expect(stats.rating).toBeNull();
    expect(prisma.review.aggregate).not.toHaveBeenCalled();
  });
});
