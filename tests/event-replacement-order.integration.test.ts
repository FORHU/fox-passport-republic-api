import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";

/**
 * api#914: replacement suggestions are ordered by what each line would cost
 * for the event, and cut off after that, not by unit price. Propose and
 * accept find any qualifying listing, not only the cheapest 20.
 */
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const EventEditSvc = (
  await import("../src/modules/event-transaction/event-edit.service")
).default;

describe("replacement order and lookup (api#914)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const users: string[] = [];
  let host = "";
  let citizen = "";
  let supplier = "";
  let n = 0;
  // A category of its own per run, so only these listings are offered.
  const category = `speakers914${run}`;
  const other = `mics914${run}`;

  const person = async (tag: string) => {
    const u = await prisma.user.create({
      data: {
        email: `ev914_${tag}_${run}@test.com`,
        password: "pw",
        name: `Ev ${tag}`,
      },
    });
    users.push(u.id);
    return u.id;
  };

  const gear = async (
    price: number,
    billingRate: "hourly" | "daily",
    cat = category,
  ) => {
    const a = await prisma.asset.create({
      data: {
        ownerId: supplier,
        category: cat,
        name: `Speaker ${run} ${++n}`,
        description: "x",
        quantity: 5,
        price: new Prisma.Decimal(price),
        billingRate,
        status: "available",
      },
    });
    return a.id;
  };

  /** An unpaid 8-hour event with an added hourly line its supplier declined. */
  const declinedLine = async () => {
    const startAt = new Date(Date.now() + 86_400_000 * (300 + ++n * 3));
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
    return prisma.eventAssetTransaction.create({
      data: {
        eventId: e.id,
        bookingId: booking.id,
        assetId: await gear(1, "hourly"),
        providerId: supplier,
        quantity: 1,
        agreedPrice: new Prisma.Decimal(8),
        billingRate: "hourly",
        periods: 8,
        status: "rejected",
        rejectionReason: "supplier_declined",
      },
    });
  };

  let daily = "";
  let farHourly = "";

  beforeAll(async () => {
    host = await person("host");
    citizen = await person("citizen");
    supplier = await person("supplier");
    // 105 hourly speakers at 10..114 an hour: 80..912 for the 8 hours.
    await prisma.asset.createMany({
      data: Array.from({ length: 105 }, (_, i) => ({
        ownerId: supplier,
        category,
        name: `Hourly ${run} ${i}`,
        description: "x",
        quantity: 5,
        price: new Prisma.Decimal(10 + i),
        billingRate: "hourly" as const,
        status: "available" as const,
      })),
    });
    // One day costs 196: dearer by unit price than every hourly one, so the
    // old cut-off (100 cheapest by unit price) never offered it, but cheaper
    // for this event than every hourly one from 25 an hour up.
    daily = await gear(196, "daily");
    farHourly = (await prisma.asset.findFirstOrThrow({
      where: { category, price: new Prisma.Decimal(50) },
      select: { id: true },
    }))!.id;
  }, 60_000);

  afterAll(async () => {
    const events = await prisma.event.findMany({
      where: { clientId: citizen },
      select: { id: true },
    });
    const eventId = { in: events.map((e) => e.id) };
    await prisma.eventEditProposal.deleteMany({ where: { eventId } });
    await prisma.eventAssetTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { userId: citizen } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.asset.deleteMany({
      where: { category: { in: [category, other] } },
    });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("offers listings by their cost for the event, before the cut-off", async () => {
    const old = await declinedLine();
    const { candidates } = await EventEditSvc.replacements(
      host,
      "asset",
      old.id,
      null,
    );
    expect(candidates).toHaveLength(20);
    const prices = candidates.map((c) => Number(c.price));
    expect(prices).toEqual([...prices].sort((a, b) => a - b));
    // 15 hourly ones cost less than 196 (10..24 an hour); then the daily one.
    const at = candidates.findIndex((c) => c.itemId === daily);
    expect(at).toBe(15);
    expect(candidates[at].price.toString()).toBe("196");
    expect(candidates[at].billing).toEqual({
      billingRate: "daily",
      periods: 1,
    });
  }, 60_000);

  it("lets the host propose, and the citizen accept, a listing past the cheapest 20", async () => {
    const old = await declinedLine();
    // 50 an hour is the 41st cheapest for this event.
    const proposal = await EventEditSvc.propose(host, {
      kind: "asset",
      transactionId: old.id,
      itemId: farHourly,
    });
    const id = (proposal as { id: string }).id;
    await EventEditSvc.accept(citizen, id);
    const line = await prisma.eventAssetTransaction.findFirstOrThrow({
      where: { eventId: old.eventId, assetId: farHourly },
    });
    expect(line.agreedPrice.toString()).toBe("400");
    expect(line.periods).toBe(8);
  }, 60_000);

  it("still refuses the declined listing itself, or one of another category", async () => {
    const old = await declinedLine();
    const mic = await gear(1, "hourly", other);
    for (const itemId of [old.assetId!, mic]) {
      await expect(
        EventEditSvc.propose(host, {
          kind: "asset",
          transactionId: old.id,
          itemId,
        }),
      ).rejects.toMatchObject({ status: 400 });
    }
  }, 60_000);
});
