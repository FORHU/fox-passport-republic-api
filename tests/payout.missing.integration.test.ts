import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/utils/prisma";
import { only } from "./helpers/cleanup";

/**
 * api#954: a booking completed without its payouts recorded is found by the
 * payout sweep and paid, once. Real database, Stripe mocked.
 */
const sent = vi.hoisted(() => [] as { amount: number; destination: string }[]);
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { retrieve: async () => ({}), cancel: vi.fn() };
    transfers = {
      create: async (a: { amount: number; destination: string }) => {
        sent.push(a);
        return { id: `tr_missing_${Math.random()}`, ...a };
      },
      list: async () => ({ data: [] }),
    };
  },
}));

const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;
const AssetRepo = (
  await import("../src/modules/asset-booking/asset-booking.repository")
).default;
const ServiceRepo = (
  await import("../src/modules/service-booking/service-booking.repository")
).default;
const BookingRepo = (await import("../src/modules/booking/booking.repository"))
  .default;
const AdminRepo = (await import("../src/modules/admin/admin.repository"))
  .default;

describe("payouts a stop kept from being recorded (api#954)", () => {
  const run = Math.random().toString(36).slice(2, 9);
  const acct = `acct_missing_${run}`;
  let owner = "";
  let citizen = "";
  let asset = "";
  let service = "";
  let event = "";
  const at = new Date(Date.now() - 5 * 86_400_000); // api#984
  const end = new Date(at.getTime() + 3_600_000);

  beforeAll(async () => {
    const person = async (tag: string, extra: object = {}) =>
      (
        await prisma.user.create({
          data: {
            email: `miss-${tag}-${run}@example.com`,
            password: "pw",
            name: tag,
            ...extra,
          },
        })
      ).id;
    owner = await person("owner", {
      stripeAccountId: acct,
      stripePayoutsEnabled: true,
    });
    citizen = await person("citizen");
    const listing = {
      ownerId: owner,
      name: `Thing ${run}`,
      description: "x",
      price: 1000,
      billingRate: "daily" as const,
    };
    asset = (
      await prisma.asset.create({
        data: { ...listing, category: "led_screens", quantity: 99 },
      })
    ).id;
    service = (
      await prisma.service.create({
        data: { ...listing, category: "photography" },
      })
    ).id;
    event = (
      await prisma.event.create({
        data: {
          clientId: citizen,
          organizerId: owner,
          name: `Do ${run}`,
          description: "x",
          eventCategory: "corporate",
          startAt: at,
          endAt: end,
          guestCount: 1,
          totalAmount: 1000,
          hostMarkupAmount: 1000,
          commissionPct: 0,
        },
      })
    ).id;
  });
  afterAll(async () => {
    const mine = only(owner, citizen);
    await prisma.payout.deleteMany({ where: { providerId: mine } });
    await prisma.booking.deleteMany({ where: { userId: mine } });
    await prisma.assetBooking.deleteMany({ where: { userId: mine } });
    await prisma.serviceBooking.deleteMany({ where: { userId: mine } });
    await prisma.event.deleteMany({ where: { id: only(event) } });
    await prisma.asset.deleteMany({ where: { id: only(asset) } });
    await prisma.service.deleteMany({ where: { id: only(service) } });
    await prisma.user.deleteMany({ where: { id: mine } });
  });

  type Status = "active" | "disputed";
  const item = (status: Status, totalAmount: number) => ({
    userId: citizen,
    status,
    paymentStatus: "paid" as const,
    totalAmount,
  });
  const kinds = {
    asset: {
      make: (status: Status, amount = 1000) =>
        prisma.assetBooking.create({
          data: {
            ...item(status, amount),
            assetId: asset,
            startDate: at,
            endDate: end,
          },
        }),
      complete: (id: string) =>
        AssetRepo.updateStatus(id, "completed", ["active"]),
      settle: (id: string) =>
        AdminRepo.updateAssetBookingStatus(id, "completed"),
      late: (id: string) =>
        prisma.assetBooking.update({
          where: { id },
          data: { payoutsDueAt: new Date(0) },
        }),
      read: (id: string) =>
        prisma.assetBooking.findUniqueOrThrow({ where: { id } }),
    },
    service: {
      make: (status: Status, amount = 1000) =>
        prisma.serviceBooking.create({
          data: {
            ...item(status, amount),
            serviceId: service,
            scheduledDate: at,
            location: "Baguio",
          },
        }),
      complete: (id: string) =>
        ServiceRepo.updateStatus(id, "completed", ["active"]),
      settle: (id: string) =>
        AdminRepo.updateServiceBookingStatus(id, "completed"),
      late: (id: string) =>
        prisma.serviceBooking.update({
          where: { id },
          data: { payoutsDueAt: new Date(0) },
        }),
      read: (id: string) =>
        prisma.serviceBooking.findUniqueOrThrow({ where: { id } }),
    },
    event: {
      make: () =>
        prisma.booking.create({
          data: {
            eventId: event,
            userId: citizen,
            guestCount: 1,
            totalAmount: 1000,
            status: "confirmed",
            startAt: at,
            endAt: end,
          },
        }),
      complete: (id: string) => BookingRepo.checkIn(id),
      settle: null,
      late: (id: string) =>
        prisma.booking.update({
          where: { id },
          data: { payoutsDueAt: new Date(0) },
        }),
      read: (id: string) => prisma.booking.findUniqueOrThrow({ where: { id } }),
    },
  };
  const paid = () => sent.filter((t) => t.destination === acct);

  it.each(["asset", "service", "event"] as const)(
    "pays a completed %s booking once, however often it runs",
    async (kind) => {
      const k = kinds[kind];
      const { id } = await k.make("active");
      await k.complete(id); // and the process stops here
      expect((await k.read(id)).payoutsDueAt).not.toBeNull();
      sent.length = 0;

      await PayoutSvc.payMissing(100); // still being completed, perhaps
      expect(paid()).toHaveLength(0);
      await k.late(id);
      await Promise.all([PayoutSvc.payMissing(100), PayoutSvc.payMissing(100)]);
      await PayoutSvc.payMissing(100);

      expect(paid().map((t) => t.amount)).toEqual([100000]);
      expect((await k.read(id)).payoutsDueAt).toBeNull();
    },
  );

  it.each(["asset", "service"] as const)(
    "pays a disputed %s booking an admin settled as completed",
    async (kind) => {
      const k = kinds[kind];
      const { id } = await k.make("disputed");
      await k.settle!(id);
      await k.late(id);
      sent.length = 0;
      await PayoutSvc.payMissing(100);
      expect(paid()).toHaveLength(1);
    },
  );

  it("doesn't try a booking with nothing to pay forever", async () => {
    const { id } = await kinds.asset.make("active", 0);
    await kinds.asset.complete(id);
    await kinds.asset.late(id);
    await PayoutSvc.payMissing(100);
    expect((await kinds.asset.read(id)).payoutsDueAt).toBeNull();
    expect(await prisma.payout.count({ where: { sourceId: id } })).toBe(0);
  });

  it("tries one again later when recording it fails", async () => {
    const { id } = await kinds.asset.make("active");
    await kinds.asset.complete(id);
    await kinds.asset.late(id);
    const down = vi
      .spyOn(prisma.payout, "createMany")
      .mockRejectedValueOnce(new Error("connection lost"));
    await PayoutSvc.payMissing(100);
    down.mockRestore();
    expect(
      (await kinds.asset.read(id)).payoutsDueAt!.getTime(),
    ).toBeGreaterThan(Date.now() - 60_000);

    await kinds.asset.late(id);
    sent.length = 0;
    await PayoutSvc.payMissing(100);
    expect(paid()).toHaveLength(1);
  });

  // api#965
  it("doesn't work out who is paid again once the payouts are recorded", async () => {
    const { id } = await kinds.event.make();
    await kinds.event.complete(id);
    await kinds.event.late(id);
    const stop = vi
      .spyOn(PayoutSvc as never, "fireTransfer" as never)
      .mockRejectedValue(new Error("stopped") as never);
    await PayoutSvc.payMissing(100);
    stop.mockRestore();
    expect(await prisma.payout.count({ where: { sourceId: id } })).toBe(1);
    expect((await kinds.event.read(id)).payoutsDueAt).toBeNull();
  });

  it("doesn't pay the Event Foxer for a cancelled event", async () => {
    const { id } = await kinds.event.make();
    await kinds.event.complete(id);
    await kinds.event.late(id);
    await prisma.event.update({
      where: { id: event },
      data: { eventStatus: "cancelled" },
    });
    await PayoutSvc.payMissing(100);
    await prisma.event.update({
      where: { id: event },
      data: { eventStatus: "ongoing" },
    });
    expect(await prisma.payout.count({ where: { sourceId: id } })).toBe(0);
  });

  it("leaves a booking completed before this to the reconciliation report", async () => {
    const b = await kinds.asset.make("active");
    await prisma.assetBooking.update({
      where: { id: b.id },
      data: { status: "completed" },
    });
    await PayoutSvc.payMissing(100);
    expect(await prisma.payout.count({ where: { sourceId: b.id } })).toBe(0);
  });
});
