import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";

/**
 * api#914: replacement suggestions are ordered by what each line would cost
 * for the event, and cut off after that, not by unit price. Propose and
 * accept find any qualifying listing, not only the cheapest 20. api#921: every
 * listing of the category is ranked, however many there are.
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

  // api#921: nothing is cut off before partners, distance and dates are known.
  describe("past the cheapest 100", () => {
    const at = { lat: 14.55, lng: 121.02 };
    const crowd = (cat: string, count: number, extra: object) =>
      prisma.asset.createMany({
        data: Array.from({ length: count }, (_, i) => ({
          ownerId: supplier,
          category: cat,
          name: `Crowd ${run} ${i}`,
          description: "x",
          quantity: 5,
          price: new Prisma.Decimal(10 + i),
          billingRate: "hourly" as const,
          status: "available" as const,
          ...extra,
        })),
      });
    const venue = async (
      price: number,
      billingRate: "hourly" | "daily",
      state: string,
      extra: object = {},
    ) =>
      (
        await prisma.venue.create({
          data: {
            name: `Hall ${run} ${++n}`,
            description: "x",
            category: "function_hall",
            capacity: 100,
            price,
            billingRate,
            address: "1 Test St",
            city: "City",
            state,
            country: "Philippines",
            mayorId: supplier,
            status: "available",
            ...extra,
          },
        })
      ).id;
    /** A declined line of `cat`, for an event held at `at`. */
    const lineAt = async (cat: string, quantity = 1) => {
      const old = await declinedLine();
      await prisma.asset.update({
        where: { id: old.assetId! },
        data: { category: cat },
      });
      await prisma.eventVenueTransaction.create({
        data: {
          eventId: old.eventId,
          bookingId: old.bookingId,
          venueId: await venue(1000, "daily", "State", at),
          providerId: supplier,
          agreedPrice: 1000,
          status: "approved",
        },
      });
      return prisma.eventAssetTransaction.update({
        where: { id: old.id },
        data: { quantity },
      });
    };
    const cat = (tag: string) => `${tag}921${run}`;

    afterAll(async () => {
      await prisma.eventTemplate.deleteMany({ where: { ownerId: host } });
      await prisma.eventVenueTransaction.deleteMany({
        where: { providerId: supplier },
      });
      await prisma.venue.deleteMany({ where: { mayorId: supplier } });
      await prisma.eventAssetTransaction.deleteMany({
        where: { providerId: supplier },
      });
      await prisma.asset.deleteMany({ where: { ownerId: supplier } });
    });

    it("offers a partner first however dear it is", async () => {
      const c = cat("partner");
      const old = await lineAt(c);
      await crowd(c, 120, {});
      const partner = await gear(900, "hourly", c);
      await prisma.eventTemplate.create({
        data: {
          ownerId: host,
          name: `Package ${run}`,
          description: "x",
          category: "corporate",
          templateAssets: {
            create: [
              {
                assetId: partner,
                matched: true,
                matchRequestStatus: "accepted",
              },
            ],
          },
        },
      });

      const { candidates } = await EventEditSvc.replacements(
        host,
        "asset",
        old.id,
      );

      expect(candidates).toHaveLength(20);
      expect(candidates[0]).toMatchObject({ itemId: partner, partner: true });
      expect(candidates[1].partner).toBe(false);
    }, 60_000);

    it("finds a near listing behind 120 cheaper far ones", async () => {
      const c = cat("near");
      const old = await lineAt(c);
      await crowd(c, 120, { lat: at.lat + 1, lng: at.lng });
      const near = await gear(900, "hourly", c);
      await prisma.asset.update({ where: { id: near }, data: at });

      const out = await EventEditSvc.replacements(host, "asset", old.id);

      expect(out.candidates.map((x) => x.itemId)).toEqual([near]);
      expect(out.outsideRadius).toBe(100);
    }, 60_000);

    it("looks past 120 listings that are taken", async () => {
      const c = cat("taken");
      const old = await lineAt(c, 2);
      // One piece each, and the event needs two.
      await crowd(c, 120, { quantity: 1 });
      const free = [await gear(800, "hourly", c), await gear(900, "hourly", c)];

      const out = await EventEditSvc.replacements(host, "asset", old.id);

      expect(out.candidates.map((x) => x.itemId)).toEqual(free);
    }, 60_000);

    it("orders a package's venues by their cost for the event", async () => {
      const old = await lineAt(cat("venue"));
      await prisma.event.update({
        where: { id: old.eventId },
        data: { packageBilling: "per_day" },
      });
      const line = await prisma.eventVenueTransaction.findFirstOrThrow({
        where: { eventId: old.eventId },
      });
      // 8 hours at 2 an hour is 16; a day is 9.
      const hourly = await venue(2, "hourly", "State", at);
      const daily = await venue(9, "daily", "State", at);

      const { candidates } = await EventEditSvc.replacements(
        host,
        "venue",
        line.id,
      );

      const ours = candidates.filter((x) => [hourly, daily].includes(x.itemId));
      expect(ours.map((x) => [x.itemId, Number(x.price)])).toEqual([
        [daily, 9],
        [hourly, 16],
      ]);
    }, 60_000);
  });
});
