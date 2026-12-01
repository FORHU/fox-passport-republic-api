import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * A service its owner paused, archived or never got approved can't be booked
 * or priced, and has no public calendar — `deletedAt` used to be the only
 * check, so anyone holding its id could book it.
 */

const serviceFind = vi.hoisted(() => vi.fn());
const reserve = vi.hoisted(() => vi.fn());

vi.mock("stripe", () => ({ default: class {} }));
vi.mock("../src/utils/redis.util", () => ({
  default: { getClient: () => null },
}));
vi.mock("../src/utils/prisma", () => ({
  connectToPrisma: vi.fn(async () => {}),
  prisma: {
    user: {
      findUnique: vi.fn(async () => ({ id: "c1", isEmailVerified: true })),
    },
    service: { findUnique: serviceFind },
    // The calendar's reads, for the owner case: nothing booked or blocked.
    eventServiceTransaction: { findMany: vi.fn(async () => []) },
    serviceBooking: { findMany: vi.fn(async () => []) },
    foxerUnavailability: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock("../src/modules/availability/availability.service", () => ({
  default: { reserve },
}));

import ServiceBookingSvc from "../src/modules/service-booking/service-booking.service";

const service = (status: string) => ({
  id: "s1",
  ownerId: "p1",
  status,
  deletedAt: null,
});

beforeEach(() => vi.clearAllMocks());

describe.each(["paused", "archived", "draft", "pending", "rejected"])(
  "a %s service",
  (status) => {
    beforeEach(() => serviceFind.mockResolvedValue(service(status)));

    it("can't be booked: 409 LISTING_UNAVAILABLE", async () => {
      await expect(
        ServiceBookingSvc.create({
          serviceId: "s1",
          userId: "c1",
          scheduledDate: "2027-06-10T10:00:00Z",
          location: "Makati",
        }),
      ).rejects.toMatchObject({ status: 409, code: "LISTING_UNAVAILABLE" });
      expect(reserve).not.toHaveBeenCalled();
    });

    it("can't be priced", async () => {
      await expect(
        ServiceBookingSvc.previewPrice({
          serviceId: "s1",
          userId: "c1",
          scheduledDate: "2027-06-10T10:00:00Z",
        }),
      ).rejects.toMatchObject({ code: "LISTING_UNAVAILABLE" });
    });

    it("has no public calendar", async () => {
      await expect(
        ServiceBookingSvc.getAvailability("s1", null),
      ).rejects.toThrow("Service not found");
    });
  },
);

describe("the owner of a paused service", () => {
  it("still sees its calendar", async () => {
    serviceFind.mockResolvedValue(service("paused"));
    const result = await ServiceBookingSvc.getAvailability("s1", null, "p1");
    expect(result).toHaveProperty("blockedDates");
  });
});
