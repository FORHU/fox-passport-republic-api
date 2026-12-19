import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import AvailabilitySvc from "../src/modules/availability/availability.service";
import { AvailabilityConflictError } from "../src/modules/availability/availability.types";

describe("same-day direct service availability", () => {
  const runId = Math.random().toString(36).slice(2, 9);
  const scheduledDate = new Date("2027-06-10T00:00:00.000Z");
  let ownerId: string | undefined;
  let customerId: string | undefined;
  let serviceId: string | undefined;
  let serviceBookingId: string | undefined;

  beforeAll(async () => {
    ownerId = (
      await prisma.user.create({
        data: {
          email: `same_day_owner_${runId}@test.com`,
          name: "Same Day Service Owner",
        },
      })
    ).id;
    customerId = (
      await prisma.user.create({
        data: {
          email: `same_day_customer_${runId}@test.com`,
          name: "Same Day Service Customer",
        },
      })
    ).id;

    const service = await prisma.service.create({
      data: {
        ownerId,
        category: "dj",
        name: `Same Day Service ${runId}`,
        description: "Availability regression fixture",
        tags: [],
        price: 1000,
        billingRate: "daily",
        status: "available",
      },
    });
    serviceId = service.id;

    const booking = await prisma.serviceBooking.create({
      data: {
        serviceId,
        userId: customerId,
        scheduledDate,
        location: "Makati",
        totalAmount: 1000,
      },
    });
    serviceBookingId = booking.id;
  });

  afterAll(async () => {
    if (serviceBookingId) {
      await prisma.serviceBooking.deleteMany({
        where: { id: serviceBookingId },
      });
    }
    if (serviceId)
      await prisma.service.deleteMany({ where: { id: serviceId } });
    const userIds = [ownerId, customerId].filter((id): id is string =>
      Boolean(id),
    );
    if (userIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  it("rejects another date-only booking for the occupied service date", async () => {
    await expect(
      prisma.$transaction((tx) =>
        AvailabilitySvc.reserve(tx, [
          {
            kind: "service",
            itemId: serviceId,
            dateRange: { start: scheduledDate, end: scheduledDate },
            location: "Makati",
          },
        ]),
      ),
    ).rejects.toBeInstanceOf(AvailabilityConflictError);
  });

  it("allows an adjacent date in the same location", async () => {
    const nextDate = new Date(scheduledDate);
    nextDate.setUTCDate(nextDate.getUTCDate() + 1);

    await expect(
      prisma.$transaction((tx) =>
        AvailabilitySvc.reserve(tx, [
          {
            kind: "service",
            itemId: serviceId!,
            dateRange: { start: nextDate, end: nextDate },
            location: "Makati",
          },
        ]),
      ),
    ).resolves.toBeUndefined();
  });
});
