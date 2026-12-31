import { afterAll, beforeAll, describe, expect, it } from "vitest";
import AssetBookingSvc from "../src/modules/asset-booking/asset-booking.service";
import AvailabilitySvc from "../src/modules/availability/availability.service";
import ServiceBookingSvc from "../src/modules/service-booking/service-booking.service";
import { prisma } from "../src/utils/prisma";

/** An abandoned gear or service checkout used to block its dates for good. */
describe("gear and service bookings nobody paid for", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const MINUTE = 60_000;
  const DAY = 24 * 60 * MINUTE;
  const now = new Date();
  let owner = "";
  let citizen = "";
  let assetId = "";
  let serviceId = "";
  let next = 10;

  const person = async (tag: string) =>
    (
      await prisma.user.create({
        data: {
          email: `unpaid_${tag}_${run}@test.com`,
          password: "pw",
          name: tag,
        },
      })
    ).id;
  /** A day of its own for each booking, `n` days from now. */
  const dates = (n = next++) => {
    const start = new Date(now.getTime() + n * DAY);
    return { start, end: new Date(start.getTime() + 60 * MINUTE) };
  };
  const old = new Date(now.getTime() - 31 * MINUTE);
  const base = { totalAmount: 1000, createdAt: old };

  const gear = (d = dates(), more = {}) =>
    prisma.assetBooking.create({
      data: {
        assetId,
        userId: citizen,
        startDate: d.start,
        endDate: d.end,
        ...base,
        ...more,
      },
    });
  const service = (d = dates(), more = {}) =>
    prisma.serviceBooking.create({
      data: {
        serviceId,
        userId: citizen,
        location: "Manila",
        scheduledDate: d.start,
        endDate: d.end,
        ...base,
        ...more,
      },
    });
  const gearStatus = async (id: string) =>
    (await prisma.assetBooking.findUniqueOrThrow({ where: { id } })).status;
  const serviceStatus = async (id: string) =>
    (await prisma.serviceBooking.findUniqueOrThrow({ where: { id } })).status;
  const reserve = (kind: "asset" | "service", d: { start: Date; end: Date }) =>
    prisma.$transaction((tx) =>
      AvailabilitySvc.reserve(tx, [
        {
          kind,
          itemId: kind === "asset" ? assetId : serviceId,
          dateRange: d,
          quantity: 1,
        },
      ]),
    );
  const sweep = async () => {
    await AssetBookingSvc.lapseUnpaid(new Date(), 1000);
    await ServiceBookingSvc.lapseUnpaid(new Date(), 1000);
  };

  beforeAll(async () => {
    owner = await person("owner");
    citizen = await person("citizen");
    const listing = {
      ownerId: owner,
      description: "x",
      price: 1000,
      billingRate: "daily" as const,
      status: "available" as const,
    };
    assetId = (
      await prisma.asset.create({
        data: { ...listing, category: "equipment", name: `Gear ${run}` },
      })
    ).id;
    serviceId = (
      await prisma.service.create({
        data: { ...listing, category: "entertainment", name: `Act ${run}` },
      })
    ).id;
  });

  afterAll(async () => {
    const users = { in: [owner, citizen] };
    await prisma.payment.deleteMany({
      where: {
        OR: [
          { assetBooking: { userId: citizen } },
          { serviceBooking: { userId: citizen } },
        ],
      },
    });
    await prisma.assetBooking.deleteMany({ where: { userId: citizen } });
    await prisma.serviceBooking.deleteMany({ where: { userId: citizen } });
    await prisma.notification.deleteMany({ where: { userId: users } });
    await prisma.asset.deleteMany({ where: { ownerId: owner } });
    await prisma.service.deleteMany({ where: { ownerId: owner } });
    await prisma.user.deleteMany({ where: { id: users } });
  });

  it("frees the dates after 30 minutes, and tells the customer once", async () => {
    const g = dates();
    const s = dates();
    const [a, b] = [await gear(g), await service(s)];
    await expect(reserve("asset", g)).rejects.toThrow(/enough/);
    await expect(reserve("service", s)).rejects.toThrow(/available/);

    await sweep();
    await sweep();

    expect(await gearStatus(a.id)).toBe("cancelled");
    expect(await serviceStatus(b.id)).toBe("cancelled");
    await expect(reserve("asset", g)).resolves.not.toThrow();
    await expect(reserve("service", s)).resolves.not.toThrow();
    const told = () =>
      prisma.notification.count({
        where: { userId: citizen, type: "BOOKING_AUTO_CANCELLED" },
      });
    await expect.poll(told).toBe(2);
  });

  it("frees them after a declined card too", async () => {
    const a = await gear(dates(), { paymentStatus: "failed" });
    await sweep();
    expect(await gearStatus(a.id)).toBe("cancelled");
  });

  it("leaves a booking that still has time to pay", async () => {
    const young = { createdAt: new Date(Date.now() - 25 * MINUTE) };
    const [a, b] = [await gear(dates(), young), await service(dates(), young)];
    await sweep();
    expect(await gearStatus(a.id)).toBe("pending");
    expect(await serviceStatus(b.id)).toBe("pending");
  });

  it("leaves a paid one, also when its payment was only just recorded", async () => {
    const confirmed = { status: "confirmed", paymentStatus: "paid" } as const;
    const a = await gear(dates(), confirmed);
    const b = await service(dates(), confirmed);
    const c = await gear();
    await prisma.payment.create({
      data: {
        assetBookingId: c.id,
        amount: 1000,
        method: "card",
        providerReference: `pi_${run}`,
        status: "paid",
      },
    });
    await sweep();
    expect(await gearStatus(a.id)).toBe("confirmed");
    expect(await serviceStatus(b.id)).toBe("confirmed");
    expect(await gearStatus(c.id)).toBe("pending");
  });

  it("leaves old ones whose dates are over, and free ones", async () => {
    const a = await gear(dates(-3));
    const b = await service(dates(-3));
    const c = await gear(dates(), { totalAmount: 0 });
    await sweep();
    expect(await gearStatus(a.id)).toBe("pending");
    expect(await serviceStatus(b.id)).toBe("pending");
    expect(await gearStatus(c.id)).toBe("pending");
  });
});
