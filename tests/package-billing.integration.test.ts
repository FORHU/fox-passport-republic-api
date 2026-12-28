import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import app from "../src/app";
import EventEditSvc from "../src/modules/event-transaction/event-edit.service";
import EventRequestSvc from "../src/modules/event-request/event-request.service";
import EventTransactionSvc from "../src/modules/event-transaction/event-transaction.service";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";

/**
 * api#858 (owner decision 2026-12-28): the customer pays the package's price,
 * per day or once per event; each Supplier is paid by their own rate over the
 * time they are reserved; and a price that doesn't cover them stops the
 * booking instead of changing either amount.
 */
describe("package billing (api#858)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const base = Math.floor(Date.now() / DAY) * DAY + 60 * DAY;
  let slot = 0;
  /** Dates of their own for each booking: 10:00, `days` days, `hours` long at the end. */
  const dates = (days: number, hours = 6) => {
    const start = base + (slot += 10) * DAY + 10 * HOUR;
    return {
      startAt: new Date(start).toISOString(),
      endAt: new Date(start + (days - 1) * DAY + hours * HOUR).toISOString(),
    };
  };

  let foxer = "";
  let guest = "";
  let foxerToken = "";
  let guestToken = "";
  const gearCategory = `sound858${run}`;

  const api = (p: string) => `/api/v1${p}`;
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });

  const user = async (tag: string, roles: string[], commissionPct = 10) =>
    (
      await prisma.user.create({
        data: {
          email: `pkg858-${tag}-${run}@test.com`,
          username: `pkg858_${tag}_${run}`,
          password: "pw",
          name: `Pkg ${tag}`,
          isEmailVerified: true,
          roleType: roles as never,
          commissionPct,
        },
      })
    ).id;
  const venue = async (billingRate: string, price: number) =>
    (
      await prisma.venue.create({
        data: {
          mayorId: foxer,
          category: "indoor",
          name: `Hall ${billingRate} ${run}`,
          description: "A hall",
          capacity: 100,
          price,
          billingRate: billingRate as never,
          address: "1 Test Street",
          city: "Manila",
          country: "Philippines",
          status: "available",
        },
      })
    ).id;
  const service = async (billingRate: string, price: number) =>
    (
      await prisma.service.create({
        data: {
          ownerId: foxer,
          category: "entertainment",
          name: `Act ${billingRate} ${run}`,
          description: "An act",
          price,
          billingRate: billingRate as never,
          status: "available",
        },
      })
    ).id;
  const gear = async (billingRate: string, price: number) =>
    (
      await prisma.asset.create({
        data: {
          ownerId: foxer,
          category: gearCategory,
          name: `Gear ${billingRate} ${price} ${run}`,
          description: "Gear",
          quantity: 50,
          price,
          billingRate: billingRate as never,
          status: "available",
        },
      })
    ).id;

  /** A published package: daily venue 1000, hourly act 200, one-time gear 300 × 2 (optional). */
  const makePackage = async (
    billing: "per_day" | "per_event",
    eventPrice: number | null,
    opts: { hourly?: boolean } = {},
  ) => {
    const t = await prisma.eventTemplate.create({
      data: {
        ownerId: foxer,
        name: `Package ${run}`,
        description: "A package",
        category: "social",
        targetCity: "Manila",
        targetCountry: "Philippines",
        status: "published",
        isPublic: true,
        billing,
        eventPrice,
      },
    });
    const line = {
      templateId: t.id,
      matched: true,
      matchRequestStatus: "accepted" as const,
    };
    await prisma.eventTemplateVenue.create({
      data: { ...line, venueId: await venue("daily", 1000) },
    });
    if (opts.hourly !== false) {
      await prisma.eventTemplateService.create({
        data: { ...line, serviceId: await service("hourly", 200) },
      });
    }
    const optional = await prisma.eventTemplateAsset.create({
      data: {
        ...line,
        assetId: await gear("one_time", 300),
        quantity: 2,
        isOptional: true,
      },
    });
    return { id: t.id, optional: optional.id };
  };

  const quote = (templateId: string, query: object) =>
    request(app)
      .get(api("/bookings/package-price-preview"))
      .query({ templateId, ...query })
      .set(as(guestToken));
  const book = (templateId: string, body: object) =>
    request(app)
      .post(api("/bookings/from-template"))
      .set(as(guestToken))
      .send({ templateId, guestCount: 2, ...body });
  const linesOf = async (templateId: string, startAt: string) => {
    const event = await prisma.event.findFirstOrThrow({
      where: { templateId, startAt: new Date(startAt) },
      include: {
        bookings: true,
        assetTransactions: true,
        serviceTransactions: true,
        venueTransactions: true,
      },
    });
    const all = [
      ...event.assetTransactions,
      ...event.serviceTransactions,
      ...event.venueTransactions,
    ].filter((l) => l.included);
    const total = all.reduce(
      (s, l) =>
        s
          .plus(l.agreedPrice)
          .plus(l.commissionAmount!)
          .plus(l.platformFeeAmount!)
          .plus(l.processingFeeAmount!),
      new Prisma.Decimal(0),
    );
    return { event, total: total.toNumber() };
  };

  beforeAll(async () => {
    foxer = await user("foxer", ["eventFoxer", "venueFoxer"]);
    guest = await user("guest", []);
    foxerToken = createTestToken(foxer, `pkg858-foxer-${run}@test.com`, [
      "eventFoxer",
      "venueFoxer",
    ]);
    guestToken = createTestToken(guest, `pkg858-guest-${run}@test.com`, []);
  });

  afterAll(async () => {
    const both = { in: [foxer, guest] };
    const events = await prisma.event.findMany({
      where: { organizerId: foxer },
      select: { id: true },
    });
    const eventId = { in: events.map((e) => e.id) };
    await prisma.notification.deleteMany({ where: { userId: both } });
    await prisma.eventEditProposal.deleteMany({ where: { eventId } });
    await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
    await prisma.eventAssetTransaction.deleteMany({ where: { eventId } });
    await prisma.eventServiceTransaction.deleteMany({ where: { eventId } });
    await prisma.payment.deleteMany({ where: { invoice: { payerId: guest } } });
    await prisma.invoice.deleteMany({ where: { payerId: guest } });
    await prisma.conversation
      .deleteMany({ where: { eventId } })
      .catch(() => undefined);
    await prisma.booking.deleteMany({ where: { userId: guest } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.eventTemplate.deleteMany({ where: { ownerId: foxer } });
    await prisma.service.deleteMany({ where: { ownerId: foxer } });
    await prisma.asset.deleteMany({ where: { ownerId: foxer } });
    await prisma.venue.deleteMany({ where: { mayorId: foxer } });
    await prisma.user.deleteMany({ where: { id: both } });
  });

  it("sells for one price over one day or three, and pays Suppliers for what is reserved", async () => {
    const pkg = await makePackage("per_event", 30000);
    for (const [days, venuePay, actPay] of [
      [1, 1000, 6 * 200],
      [3, 3000, 54 * 200],
    ]) {
      const when = dates(days);
      const shown = await quote(pkg.id, when);
      expect(shown.status, JSON.stringify(shown.body)).toBe(200);
      expect(shown.body.data).toMatchObject({
        totalAmount: 30000,
        fullTotalAmount: 30000,
        periods: 1,
        billingRate: "one_time",
      });
      const res = await book(pkg.id, { ...when, quotedTotal: 30000 });
      expect(res.status, JSON.stringify(res.body)).toBe(201);

      const { event, total } = await linesOf(pkg.id, when.startAt);
      expect(total).toBe(30000);
      expect(Number(event.totalAmount)).toBe(30000);
      expect(Number(event.bookings[0].totalAmount)).toBe(30000);
      expect(event.packageBilling).toBe("per_event");
      expect(Number(event.packagePrice)).toBe(30000);
      expect(Number(event.venueTransactions[0].agreedPrice)).toBe(venuePay);
      expect(Number(event.serviceTransactions[0].agreedPrice)).toBe(actPay);
      // One-time gear, twice: the same whatever the days.
      expect(Number(event.assetTransactions[0].agreedPrice)).toBe(600);
      const pay = venuePay + actPay + 600;
      expect(Number(event.itemsTotal)).toBe(pay);
      expect(
        Number(event.hostMarkupAmount) +
          Number(event.platformFeeAmount) +
          Number(event.processingFeeAmount),
      ).toBeCloseTo(30000 - pay, 2);
    }
  });

  it("refuses a stay the price can't cover, makes nothing, and tells the owner once", async () => {
    const pkg = await makePackage("per_event", 5000);
    expect((await quote(pkg.id, dates(1))).status).toBe(200);
    const when = dates(3);
    const before = await prisma.event.count({ where: { clientId: guest } });
    for (const res of [await quote(pkg.id, when), await book(pkg.id, when)]) {
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("PACKAGE_REPRICE_REQUIRED");
      // The customer never sees what the Suppliers are paid.
      expect(JSON.stringify(res.body)).not.toMatch(/1440|15\d{3}/);
    }
    expect(await prisma.event.count({ where: { clientId: guest } })).toBe(
      before,
    );
    const notices = await prisma.notification.findMany({
      where: { userId: foxer, type: "PACKAGE_REPRICE_REQUIRED" },
    });
    const mine = notices.filter(
      (n) => (n.metadata as { templateId?: string }).templateId === pkg.id,
    );
    expect(mine).toHaveLength(1);
    expect(mine[0].message).toContain("PHP 5000.00");

    // Repriced by its owner, it can be booked.
    const saved = await request(app)
      .put(api(`/event-templates/${pkg.id}`))
      .set(as(foxerToken))
      .send({ eventPrice: 20000 });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await quote(pkg.id, when)).body.data.totalAmount).toBe(20000);
  });

  it("keeps its price when an optional item is left out", async () => {
    const pkg = await makePackage("per_event", 9000);
    const res = await quote(pkg.id, {
      ...dates(1),
      excludedAssetIds: pkg.optional,
    });
    expect(res.body.data).toMatchObject({
      totalAmount: 9000,
      fullTotalAmount: 9000,
      optionalItems: [{ id: pkg.optional, totalAmount: 0, included: false }],
    });
  });

  it("charges a per-day package for each day, and pays a one-time Supplier once", async () => {
    const pkg = await makePackage("per_day", null, { hourly: false });
    const one = await quote(pkg.id, dates(1));
    const when = dates(3);
    const three = await quote(pkg.id, when);
    expect(three.body.data.totalAmount).toBeCloseTo(
      one.body.data.totalAmount * 3,
      2,
    );
    const res = await book(pkg.id, {
      ...when,
      quotedTotal: three.body.data.totalAmount,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const { event, total } = await linesOf(pkg.id, when.startAt);
    expect(total).toBe(three.body.data.totalAmount);
    expect(Number(event.venueTransactions[0].agreedPrice)).toBe(3000);
    expect(Number(event.assetTransactions[0].agreedPrice)).toBe(600);
    expect(event.packagePrice).toBeNull();
  });

  it("refuses a per-day package whose hourly Supplier costs more than the days bring in", async () => {
    const pkg = await makePackage("per_day", null);
    const res = await quote(pkg.id, dates(3));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PACKAGE_REPRICE_REQUIRED");
  });

  it("is saved per event only with a price, and shows that price", async () => {
    const pkg = await makePackage("per_day", null);
    const put = (body: object) =>
      request(app)
        .put(api(`/event-templates/${pkg.id}`))
        .set(as(foxerToken))
        .send(body);
    const none = await put({ billing: "per_event" });
    expect(none.status).toBe(400);
    expect(none.body.code).toBe("EVENT_PRICE_REQUIRED");
    for (const eventPrice of [0, -5, 10.005]) {
      expect((await put({ billing: "per_event", eventPrice })).status).toBe(
        400,
      );
    }
    const ok = await put({ billing: "per_event", eventPrice: 12345.67 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.template).toMatchObject({
      billing: "per_event",
      estimatedTotal: 12345.67,
      price: 12345.67,
      breakdown: null,
    });
    // Its price can't be cleared while it is charged per event.
    expect((await put({ eventPrice: null })).status).toBe(400);
    expect((await put({ billing: "per_day" })).status).toBe(200);
  });

  it("prices a request made from the package the same way", async () => {
    const pkg = await makePackage("per_event", 25000);
    const when = dates(2);
    const event = await EventRequestSvc.spawnRequestFromTemplate({
      clientId: guest,
      templateId: pkg.id,
      name: `Request ${run}`,
      description: "x",
      startAt: new Date(when.startAt),
      endAt: new Date(when.endAt),
      guestCount: 2,
    });
    expect(Number(event.totalAmount)).toBe(25000);
    // Repriced before the lines are written: the request keeps its price.
    await prisma.eventTemplate.update({
      where: { id: pkg.id },
      data: { eventPrice: 90000 },
    });
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: guest,
        guestCount: 2,
        totalAmount: event.totalAmount,
        startAt: event.startAt,
        endAt: event.endAt,
      },
    });
    await EventTransactionSvc.createTransactionsFromTemplate(
      event.id,
      booking.id,
    );
    expect((await linesOf(pkg.id, when.startAt)).total).toBe(25000);
  });

  it("says when a package has no Suppliers, instead of asking for a higher price", async () => {
    const t = await prisma.eventTemplate.create({
      data: {
        ownerId: foxer,
        name: `Empty ${run}`,
        description: "x",
        category: "social",
        status: "published",
        isPublic: true,
        billing: "per_event",
        eventPrice: 10000,
      },
    });
    const when = dates(1);
    await expect(
      EventRequestSvc.pricePackageRequest(t.id, {
        startAt: new Date(when.startAt),
        endAt: new Date(when.endAt),
      }),
    ).rejects.toMatchObject({ status: 409, code: "PACKAGE_WITHOUT_SUPPLIERS" });
  });

  it("neither prices nor books a Supplier who left the package", async () => {
    const pkg = await makePackage("per_event", 25000);
    await prisma.eventTemplateService.updateMany({
      where: { templateId: pkg.id },
      data: { supplierWithdrawnAt: new Date() },
    });
    const when = dates(1);
    const event = await EventRequestSvc.spawnRequestFromTemplate({
      clientId: guest,
      templateId: pkg.id,
      name: `Left ${run}`,
      description: "x",
      startAt: new Date(when.startAt),
      endAt: new Date(when.endAt),
      guestCount: 2,
    });
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: guest,
        guestCount: 2,
        totalAmount: event.totalAmount,
        startAt: event.startAt,
        endAt: event.endAt,
      },
    });
    await EventTransactionSvc.createTransactionsFromTemplate(
      event.id,
      booking.id,
    );
    const made = await linesOf(pkg.id, when.startAt);
    expect(made.event.serviceTransactions).toHaveLength(0);
    expect(made.total).toBe(25000);
  });

  describe("replacing a Supplier", () => {
    const booked = async (billing: "per_day" | "per_event") => {
      const pkg = await makePackage(
        billing,
        billing === "per_event" ? 20000 : null,
        { hourly: false },
      );
      const when = dates(3);
      const res = await book(pkg.id, when);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const { event } = await linesOf(pkg.id, when.startAt);
      const line = await prisma.eventAssetTransaction.update({
        where: { id: event.assetTransactions[0].id },
        data: { status: "rejected", rejectionReason: "supplier_declined" },
      });
      return { pkg, event, line, when };
    };

    it("never moves a per-event customer's price; the owner bears the difference", async () => {
      const { pkg, line, when } = await booked("per_event");
      // 400 a day × 2 × 3 days, where the old gear was 600 for the event.
      const dearer = await gear("daily", 400);
      const proposal = (await EventEditSvc.propose(foxer, {
        kind: "asset",
        transactionId: line.id,
        itemId: dearer,
      })) as { id: string; priceDelta: Prisma.Decimal };
      expect(proposal.priceDelta.toNumber()).toBe(0);
      await EventEditSvc.accept(guest, proposal.id);
      const { event } = await linesOf(pkg.id, when.startAt);
      const added = event.assetTransactions.find((a) => a.assetId === dearer)!;
      expect(Number(added.agreedPrice)).toBe(2400);
      expect(added.periods).toBeNull();
      const whole = (l: typeof added) =>
        Number(l.agreedPrice) +
        Number(l.commissionAmount) +
        Number(l.platformFeeAmount) +
        Number(l.processingFeeAmount);
      expect(whole(added)).toBeCloseTo(whole(line), 2);
      expect(Number(event.totalAmount)).toBe(20000);

      // What is paid out from the Event's own totals follows the swap, so
      // Suppliers, the Event Foxer and the fees never come to more than was
      // charged.
      const live = [
        ...event.venueTransactions,
        ...event.serviceTransactions,
        ...event.assetTransactions.filter((a) => a.assetId === dearer),
      ];
      const sum = (k: "agreedPrice" | "commissionAmount") =>
        live.reduce((n, l) => n + Number(l[k]), 0);
      expect(Number(event.itemsTotal)).toBeCloseTo(sum("agreedPrice"), 2);
      expect(Number(event.hostMarkupAmount)).toBeCloseTo(
        sum("commissionAmount"),
        2,
      );
      expect(
        Number(event.itemsTotal) +
          Number(event.hostMarkupAmount) +
          Number(event.platformFeeAmount) +
          Number(event.processingFeeAmount),
      ).toBeCloseTo(20000, 2);
      const booking = await prisma.booking.findFirstOrThrow({
        where: { eventId: event.id },
      });
      expect(Number(booking.hostMarkup)).toBe(Number(event.hostMarkupAmount));
      expect(Number(booking.platformFee)).toBe(Number(event.platformFeeAmount));
    });

    it("ends a proposal that stopped fitting the price, without the host's reasons", async () => {
      const { line } = await booked("per_event");
      const fits = await gear("daily", 400);
      const proposal = (await EventEditSvc.propose(foxer, {
        kind: "asset",
        transactionId: line.id,
        itemId: fits,
      })) as { id: string };
      await prisma.asset.update({ where: { id: fits }, data: { price: 5000 } });
      await expect(
        EventEditSvc.accept(guest, proposal.id),
      ).rejects.toMatchObject({ status: 409, code: "PROPOSAL_PRICE_CHANGED" });
      expect(
        (
          await prisma.eventEditProposal.findUniqueOrThrow({
            where: { id: proposal.id },
          })
        ).status,
      ).toBe("expired");
    });

    it("refuses one its share of the price can't cover", async () => {
      const { line } = await booked("per_event");
      const tooDear = await gear("daily", 5000);
      await expect(
        EventEditSvc.propose(foxer, {
          kind: "asset",
          transactionId: line.id,
          itemId: tooDear,
        }),
      ).rejects.toMatchObject({
        status: 409,
        code: "PACKAGE_REPRICE_REQUIRED",
      });
    });

    it("prices a per-day package's replacement for the time reserved, with the customer's say", async () => {
      const { pkg, line, when } = await booked("per_day");
      const daily = await gear("daily", 400);
      const proposal = (await EventEditSvc.propose(foxer, {
        kind: "asset",
        transactionId: line.id,
        itemId: daily,
      })) as { id: string; proposedPrice: Prisma.Decimal };
      // 400 × 2 × 3 days, plus 10% commission and the fees on it.
      expect(proposal.proposedPrice.toNumber()).toBeGreaterThan(2640);
      await EventEditSvc.accept(guest, proposal.id);
      const { event } = await linesOf(pkg.id, when.startAt);
      const added = event.assetTransactions.find((a) => a.assetId === daily)!;
      expect(Number(added.agreedPrice)).toBe(2400);
    });
  });
});
