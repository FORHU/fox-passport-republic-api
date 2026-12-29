import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * api#983: the Foxer list sends each Foxer's rating, the same numbers as the
 * profile: over every listing the profile counts, not only the three of each
 * the list shows, and with no query per Foxer.
 */

const db = vi.hoisted(() => ({
  user: { findMany: vi.fn(), count: vi.fn() },
  service: { findMany: vi.fn() },
  asset: { findMany: vi.fn() },
  venue: { findMany: vi.fn() },
  review: { groupBy: vi.fn() },
}));
vi.mock("../src/utils/prisma", () => ({ prisma: db }));

import UsersRepo from "../src/modules/users/users.repository";

const foxer = (id: string) => ({
  id,
  name: id,
  services: [],
  assets: [],
  venues: [],
  eventTemplates: [],
});

beforeEach(() => {
  vi.clearAllMocks();
  db.user.findMany.mockResolvedValue([foxer("ana"), foxer("ben")]);
  db.user.count.mockResolvedValue(2);
  // Ana has four services, more than the three the list shows, and a venue.
  db.service.findMany.mockResolvedValue([
    { id: "s1", ownerId: "ana" },
    { id: "s2", ownerId: "ana" },
    { id: "s3", ownerId: "ana" },
    { id: "s4", ownerId: "ana" },
  ]);
  db.asset.findMany.mockResolvedValue([]);
  db.venue.findMany.mockResolvedValue([{ id: "v1", mayorId: "ana" }]);
  db.review.groupBy.mockResolvedValue([
    { entityId: "s4", _avg: { rating: 4 }, _count: { id: 2 } },
    { entityId: "v1", _avg: { rating: 5 }, _count: { id: 2 } },
  ]);
});

describe("UsersRepo.findFoxers ratings", () => {
  it("gives each Foxer the average over all their listings", async () => {
    const { foxers } = await UsersRepo.findFoxers();

    expect(foxers[0]).toMatchObject({
      id: "ana",
      avgRating: 4.5,
      reviewCount: 4,
    });
  });

  it("sends null and 0 for a Foxer with no reviews", async () => {
    const { foxers } = await UsersRepo.findFoxers();

    expect(foxers[1]).toMatchObject({
      id: "ben",
      avgRating: null,
      reviewCount: 0,
    });
  });

  it("reads the page's listings once, not once per Foxer", async () => {
    await UsersRepo.findFoxers();

    expect(db.service.findMany).toHaveBeenCalledTimes(1);
    expect(db.service.findMany.mock.calls[0][0].where).toMatchObject({
      ownerId: { in: ["ana", "ben"] },
      status: "available",
      deletedAt: null,
    });
    expect(db.asset.findMany).toHaveBeenCalledTimes(1);
    expect(db.venue.findMany).toHaveBeenCalledTimes(1);
    expect(db.review.groupBy).toHaveBeenCalledTimes(1);
  });

  it("asks for nothing more when the page is empty", async () => {
    db.user.findMany.mockResolvedValue([]);
    db.user.count.mockResolvedValue(0);

    const { foxers } = await UsersRepo.findFoxers();

    expect(foxers).toEqual([]);
    expect(db.service.findMany).not.toHaveBeenCalled();
    expect(db.review.groupBy).not.toHaveBeenCalled();
  });
});
