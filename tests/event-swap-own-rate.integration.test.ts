import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";

/**
 * api#911: a replacement for an item added to a booking (api#860) is priced by
 * its own rate over the event's time, and its line keeps that rate and those
 * periods. A replacement for a package's own item is priced as before.
 */
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const EventEditSvc = (
  await import("../src/modules/event-transaction/event-edit.service")
).default;

describe("a replacement's price (api#911)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const users: string[] = [];
  const assets: string[] = [];
  const services: string[] = [];
  let host = "";
  let citizen = "";
  let supplier = "";
  let n = 0;

  const person = async (tag: string) => {
    const u = await prisma.user.create({
      data: {
        email: `ev911_${tag}_${run}@test.com`,
        password: "pw",
        name: `Ev ${tag}`,
      },
    });
    users.push(u.id);
    return u.id;
  };
  // A category of its own per run, so only these listings are offered.
  const gearCategory = `lighting911${run}`;
  const gear = async (price: number) => {
    const a = await prisma.asset.create({
      data: {
        ownerId: supplier,
        category: gearCategory,
        name: `Light ${run} ${++n}`,
        description: "x",
        quantity: 5,
        price: new Prisma.Decimal(price),
        billingRate: "hourly",
        status: "available",
      },
    });
    assets.push(a.id);
    return a.id;
  };
  const service = async (price: number) => {
    const s = await prisma.service.create({
      data: {
        ownerId: supplier,
        category: "photography",
        name: `Photos ${run} ${++n}`,
        description: "x",
        price: new Prisma.Decimal(price),
        billingRate: "hourly",
        status: "available",
      },
    });
    services.push(s.id);
    return s.id;
  };

  /** An unpaid 8-hour event whose supplier for one line declined. */
  const event = async () => {
    const startAt = new Date(Date.now() + 86_400_000 * (200 + ++n * 3));
    const endAt = new Date(startAt.getTime() + 8 * 3_600_000);
    const e = await prisma.event.create({
      data: {
        clientId: citizen,
        organizerId: host,
        name: `Gala ${run} ${n}`,
        description: "x",
        eventCategory: "corporate",
        startAt,
        endAt,
        guestCount: 10,
        totalAmount: 1000,
      },
    });
    const booking = await prisma.booking.create({
      data: {
        eventId: e.id,
        userId: citizen,
        guestCount: 10,
        totalAmount: 1000,
        status: "pending",
        startAt,
        endAt,
      },
    });
    return { event: e, booking };
  };

  const swap = async (
    kind: "asset" | "service",
    oldId: string,
    itemId: string,
  ) => {
    const proposal = await EventEditSvc.propose(host, {
      kind,
      transactionId: oldId,
      itemId,
    });
    const id = (proposal as { id: string }).id;
    const stored = await prisma.eventEditProposal.findUniqueOrThrow({
      where: { id },
    });
    await EventEditSvc.accept(citizen, id);
    return stored;
  };

  beforeAll(async () => {
    host = await person("host");
    citizen = await person("citizen");
    supplier = await person("supplier");
  });

  afterAll(async () => {
    const events = await prisma.event.findMany({
      where: { clientId: citizen },
      select: { id: true },
    });
    const eventId = { in: events.map((e) => e.id) };
    await prisma.eventEditProposal.deleteMany({ where: { eventId } });
    await prisma.eventAssetTransaction.deleteMany({ where: { eventId } });
    await prisma.eventServiceTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { userId: citizen } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.asset.deleteMany({ where: { id: { in: assets } } });
    await prisma.service.deleteMany({ where: { id: { in: services } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("prices an added hourly item's replacement for the event's 8 hours, and keeps the rate", async () => {
    const { event: e, booking } = await event();
    const old = await prisma.eventAssetTransaction.create({
      data: {
        eventId: e.id,
        bookingId: booking.id,
        assetId: await gear(10),
        providerId: supplier,
        quantity: 1,
        agreedPrice: new Prisma.Decimal(80),
        billingRate: "hourly",
        periods: 8,
        status: "rejected",
        rejectionReason: "supplier_declined",
      },
    });
    const replacement = await gear(12);

    // The host is shown the price the citizen will pay for (api#911).
    const { candidates } = await EventEditSvc.replacements(
      host,
      "asset",
      old.id,
      null,
    );
    const shown = candidates.find((c) => c.itemId === replacement);
    expect(shown?.price.toString()).toBe("96");

    const proposal = await swap("asset", old.id, replacement);
    // 12 an hour × 8 hours, before the host's commission and fees.
    const line = await prisma.eventAssetTransaction.findFirstOrThrow({
      where: { eventId: e.id, assetId: replacement },
    });
    expect(line.agreedPrice.toString()).toBe("96");
    expect(line.billingRate).toBe("hourly");
    expect(line.periods).toBe(8);
    expect(proposal.proposedPrice.gte(96)).toBe(true);
  });

  it("does the same for an added service", async () => {
    const { event: e, booking } = await event();
    const old = await prisma.eventServiceTransaction.create({
      data: {
        eventId: e.id,
        bookingId: booking.id,
        serviceId: await service(20),
        providerId: supplier,
        agreedPrice: new Prisma.Decimal(160),
        billingRate: "hourly",
        periods: 8,
        status: "rejected",
        rejectionReason: "supplier_declined",
      },
    });
    const replacement = await service(25);
    await swap("service", old.id, replacement);
    const line = await prisma.eventServiceTransaction.findFirstOrThrow({
      where: { eventId: e.id, serviceId: replacement },
    });
    expect(line.agreedPrice.toString()).toBe("200");
    expect(line.billingRate).toBe("hourly");
    expect(line.periods).toBe(8);
  });

  it("leaves a package item's replacement priced as listed", async () => {
    const { event: e, booking } = await event();
    const old = await prisma.eventAssetTransaction.create({
      data: {
        eventId: e.id,
        bookingId: booking.id,
        assetId: await gear(10),
        providerId: supplier,
        quantity: 1,
        agreedPrice: new Prisma.Decimal(10),
        status: "rejected",
        rejectionReason: "supplier_declined",
      },
    });
    const replacement = await gear(12);
    await swap("asset", old.id, replacement);
    const line = await prisma.eventAssetTransaction.findFirstOrThrow({
      where: { eventId: e.id, assetId: replacement },
    });
    expect(line.agreedPrice.toString()).toBe("12");
    expect(line.billingRate).toBeNull();
    expect(line.periods).toBeNull();
  });
});
