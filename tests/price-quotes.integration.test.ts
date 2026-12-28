import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";

/**
 * A price preview and the booking it stands for always agree (api#850): the
 * quote is what the booking stores, and a booking made for another total is
 * refused before anything is created.
 */
describe("price quotes", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  // Whole UTC days, well ahead, each booking on its own.
  const base = Math.floor(Date.now() / DAY) * DAY + 40 * DAY;
  const at = (days: number, hours = 0) =>
    new Date(base + days * DAY + hours * HOUR).toISOString();

  let foxer = "";
  let guest = "";
  let token = "";
  const ids = { venue: "", template: "", gearLine: "", serviceLine: "" };

  const api = (path: string) => `/api/v1${path}`;
  const get = (path: string, query: object) =>
    request(app)
      .get(api(path))
      .query(query)
      .set("Authorization", `Bearer ${token}`);
  const post = (path: string, body: object) =>
    request(app)
      .post(api(path))
      .set("Authorization", `Bearer ${token}`)
      .send(body);

  const makeUser = async (name: string, roles: string[]) =>
    (
      await prisma.user.create({
        data: {
          email: `quotes-${name}-${run}@test.com`,
          username: `quotes_${name}_${run}`,
          password: "pw",
          name: `Quotes ${name}`,
          isEmailVerified: true,
          roleType: roles as never,
        },
      })
    ).id;

  const makeService = async (billingRate: string, price: number) =>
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

  const makeAsset = async (billingRate: string, price: number) =>
    (
      await prisma.asset.create({
        data: {
          ownerId: foxer,
          category: "equipment",
          name: `Gear ${billingRate} ${run}`,
          description: "Some gear",
          quantity: 5,
          price,
          billingRate: billingRate as never,
          status: "available",
        },
      })
    ).id;

  /** What the fee line and the lines above it always add up to. */
  const addsUp = (q: {
    subtotalAmount: number;
    discountAmount: number;
    platformFeeAmount: number;
    totalAmount: number;
  }) =>
    expect(
      q.subtotalAmount - q.discountAmount + q.platformFeeAmount,
    ).toBeCloseTo(q.totalAmount, 2);

  beforeAll(async () => {
    foxer = await makeUser("foxer", ["eventFoxer", "venueFoxer"]);
    guest = await makeUser("guest", []);
    token = createTestToken(guest, `quotes-guest-${run}@test.com`, []);
    ids.venue = (
      await prisma.venue.create({
        data: {
          mayorId: foxer,
          category: "indoor",
          name: `Quote Hall ${run}`,
          description: "A hall",
          capacity: 100,
          price: 1000,
          billingRate: "daily",
          address: "1 Test Street",
          city: "Manila",
          country: "Philippines",
          status: "available",
        },
      })
    ).id;
    ids.template = (
      await prisma.eventTemplate.create({
        data: {
          ownerId: foxer,
          name: `Quote package ${run}`,
          description: "A package",
          category: "social",
          targetCity: "Manila",
          targetCountry: "Philippines",
          status: "published",
          isPublic: true,
        },
      })
    ).id;
    const line = {
      templateId: ids.template,
      matched: true,
      matchRequestStatus: "accepted" as const,
    };
    await prisma.eventTemplateVenue.create({
      data: { ...line, venueId: ids.venue },
    });
    ids.gearLine = (
      await prisma.eventTemplateAsset.create({
        data: {
          ...line,
          assetId: await makeAsset("daily", 333.33),
          quantity: 2,
          isOptional: true,
        },
      })
    ).id;
    ids.serviceLine = (
      await prisma.eventTemplateService.create({
        data: { ...line, serviceId: await makeService("one_time", 450.55) },
      })
    ).id;
  });

  afterAll(async () => {
    const both = { in: [foxer, guest] };
    await prisma.notification.deleteMany({ where: { userId: both } });
    for (const t of [
      prisma.eventVenueTransaction,
      prisma.eventAssetTransaction,
      prisma.eventServiceTransaction,
    ] as { deleteMany: (a: object) => Promise<unknown> }[]) {
      await t.deleteMany({ where: { providerId: foxer } });
    }
    await prisma.serviceBooking.deleteMany({ where: { userId: guest } });
    await prisma.assetBooking.deleteMany({ where: { userId: guest } });
    await prisma.payment.deleteMany({
      where: { invoice: { payerId: guest } },
    });
    await prisma.invoice.deleteMany({ where: { payerId: guest } });
    await prisma.booking.deleteMany({ where: { userId: guest } });
    await prisma.event.deleteMany({ where: { organizerId: foxer } });
    await prisma.eventTemplate.deleteMany({ where: { ownerId: foxer } });
    await prisma.service.deleteMany({ where: { ownerId: foxer } });
    await prisma.asset.deleteMany({ where: { ownerId: foxer } });
    await prisma.venue.deleteMany({ where: { mayorId: foxer } });
    await prisma.user.deleteMany({ where: { id: both } });
  });

  it("needs an account, as booking does", async () => {
    for (const path of [
      "/bookings/package-price-preview",
      "/bookings/venue-price-preview",
      "/service/bookings/price-preview",
      "/asset/bookings/price-preview",
    ]) {
      expect((await request(app).get(api(path))).status, path).toBe(401);
    }
  });

  describe("a package", () => {
    const PREVIEW = "/bookings/package-price-preview";
    const quote = async (startAt: string, endAt: string, more: object = {}) => {
      const res = await get(PREVIEW, {
        templateId: ids.template,
        startAt,
        endAt,
        ...more,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.data;
    };

    it("costs its price for each day", async () => {
      const one = await quote(at(0, 10), at(0, 16));
      const three = await quote(at(0, 10), at(2, 16));
      expect(one).toMatchObject({
        periods: 1,
        billingRate: "daily",
        currency: "PHP",
        itemsTotal: 2117.21,
      });
      expect(three).toMatchObject({ periods: 3, itemsTotal: 6351.63 });
      addsUp(one);
      addsUp(three);
    });

    it("says what leaving an optional item out saves", async () => {
      const all = await quote(at(0, 10), at(1, 16));
      const less = await quote(at(0, 10), at(1, 16), {
        excludedAssetIds: ids.gearLine,
      });
      expect(all.optionalItems).toEqual([
        expect.objectContaining({
          id: ids.gearLine,
          kind: "asset",
          included: true,
        }),
      ]);
      expect(less.optionalItems[0].included).toBe(false);
      expect(less.fullTotalAmount).toBe(all.totalAmount);
      expect(all.totalAmount - less.totalAmount).toBeCloseTo(
        all.optionalItems[0].totalAmount,
        2,
      );
    });

    it("can't leave out a required item (api#856)", async () => {
      const dates = { startAt: at(20, 10), endAt: at(20, 16) };
      const before = await prisma.event.count({ where: { clientId: guest } });
      for (const left of [{ excludedServiceIds: ids.serviceLine }]) {
        const preview = await get(PREVIEW, {
          templateId: ids.template,
          ...dates,
          ...left,
        });
        expect(preview.status, JSON.stringify(left)).toBe(400);
        expect(preview.body.code).toBe("REQUIRED_ITEM_EXCLUDED");
        const [key, id] = Object.entries(left)[0];
        const res = await post("/bookings/from-template", {
          templateId: ids.template,
          guestCount: 2,
          ...dates,
          [key]: [id],
        });
        expect(res.status, JSON.stringify(res.body)).toBe(400);
        expect(res.body).toMatchObject({
          success: false,
          code: "REQUIRED_ITEM_EXCLUDED",
        });
      }
      expect(await prisma.event.count({ where: { clientId: guest } })).toBe(
        before,
      );
      // An optional item, or an id that isn't on the package, still works.
      expect(
        (
          await get(PREVIEW, {
            templateId: ids.template,
            ...dates,
            excludedAssetIds: `${ids.gearLine},not-a-line`,
          })
        ).status,
      ).toBe(200);
    });

    it("is booked for exactly the quote", async () => {
      const dates = { startAt: at(5, 10), endAt: at(7, 16) };
      const shown = await quote(dates.startAt, dates.endAt, {
        excludedAssetIds: ids.gearLine,
      });
      const res = await post("/bookings/from-template", {
        templateId: ids.template,
        guestCount: 2,
        ...dates,
        excludedAssetIds: [ids.gearLine],
        quotedTotal: shown.totalAmount,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const stored = await prisma.booking.findFirstOrThrow({
        where: { userId: guest, event: { templateId: ids.template } },
        include: { event: true },
      });
      expect(Number(stored.totalAmount)).toBe(shown.totalAmount);
      expect(Number(stored.event!.platformFeeAmount)).toBe(
        shown.platformFeeAmount,
      );
      expect(Number(stored.event!.processingFeeAmount)).toBe(
        shown.processingFeeAmount,
      );
    });

    it("is refused at another total, with the new quote and nothing made", async () => {
      const dates = { startAt: at(12, 10), endAt: at(13, 16) };
      const oneDay = await quote(at(12, 10), at(12, 16));
      const before = await prisma.event.count({ where: { clientId: guest } });
      const res = await post("/bookings/from-template", {
        templateId: ids.template,
        guestCount: 2,
        ...dates,
        quotedTotal: oneDay.totalAmount,
      });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ success: false, code: "PRICE_CHANGED" });
      expect(res.body.details.quote).toMatchObject({ periods: 2 });
      expect(res.body.details.quote.totalAmount).toBe(
        (await quote(dates.startAt, dates.endAt)).totalAmount,
      );
      expect(await prisma.event.count({ where: { clientId: guest } })).toBe(
        before,
      );
    });

    it("costs its price once for a per-event package, and the Event keeps that (api#858)", async () => {
      const foxerToken = createTestToken(
        foxer,
        `quotes-foxer-${run}@test.com`,
        ["eventFoxer", "venueFoxer"],
      );
      const put = (body: object) =>
        request(app)
          .put(api(`/event-templates/${ids.template}`))
          .set("Authorization", `Bearer ${foxerToken}`)
          .send(body);
      expect((await put({ billing: "per_hour" })).status).toBe(400);
      try {
        const set = await put({ billing: "per_event" });
        expect(set.status, JSON.stringify(set.body)).toBe(200);
        expect(set.body.template.billing).toBe("per_event");
        // Dates are still checked, though the days don't change the price.
        const back = await get(PREVIEW, {
          templateId: ids.template,
          startAt: at(100, 10),
          endAt: at(100, 10),
        });
        expect(back.status).toBe(400);
        const dates = { startAt: at(100, 10), endAt: at(102, 16) };
        const three = await quote(dates.startAt, dates.endAt);
        expect(three).toMatchObject({
          periods: 1,
          billingRate: "one_time",
          itemsTotal: 2117.21,
        });
        addsUp(three);
        const res = await post("/bookings/from-template", {
          templateId: ids.template,
          guestCount: 2,
          ...dates,
          quotedTotal: three.totalAmount,
        });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        const event = await prisma.event.findFirstOrThrow({
          where: { templateId: ids.template, startAt: new Date(dates.startAt) },
        });
        expect(event.packageBilling).toBe("per_event");
        expect(Number(event.totalAmount)).toBe(three.totalAmount);
      } finally {
        // Through the API, which refreshes the cached package.
        expect((await put({ billing: "per_day" })).status).toBe(200);
      }
      // Back to per day: three days cost three times, as before.
      const again = await quote(at(100, 10), at(102, 16));
      expect(again).toMatchObject({ periods: 3, billingRate: "daily" });
    });

    it("answers 404 for a package nobody can book, 400 for dates the wrong way round", async () => {
      const dates = { startAt: at(0, 10), endAt: at(0, 16) };
      expect(
        (await get(PREVIEW, { templateId: "nope", ...dates })).status,
      ).toBe(404);
      const back = await get(PREVIEW, {
        templateId: ids.template,
        startAt: dates.endAt,
        endAt: dates.startAt,
      });
      expect(back.status).toBe(400);
    });
  });

  describe("a service", () => {
    const PREVIEW = "/service/bookings/price-preview";

    it.each([
      ["one_time", at(20, 9), at(22, 12), 1],
      ["hourly", at(23, 9), at(23, 12), 3],
      // Two evenings are one stretch of time: every hour between counts.
      ["hourly", at(24, 9), at(25, 12), 27],
      ["daily", at(26, 9), at(28, 9), 2],
      ["weekly", at(30, 9), at(38, 9), 2],
    ])(
      "%s from %s to %s is booked for its quote",
      async (rate, scheduledDate, endDate, periods) => {
        const serviceId = await makeService(rate, 199.99);
        const dates = { serviceId, scheduledDate, endDate };
        const res = await get(PREVIEW, dates);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const shown = res.body.data;
        expect(shown).toMatchObject({
          billingRate: rate,
          unitPrice: 199.99,
          periods,
          quantity: 1,
          itemsTotal: Math.round(19999 * periods) / 100,
        });
        addsUp(shown);

        const body = { ...dates, location: "Manila" };
        const wrong = await post("/service/bookings", {
          ...body,
          quotedTotal: shown.totalAmount + 0.01,
        });
        expect(wrong.status).toBe(409);
        expect(wrong.body.code).toBe("PRICE_CHANGED");
        expect(
          await prisma.serviceBooking.count({ where: { serviceId } }),
        ).toBe(0);

        const booked = await post("/service/bookings", {
          ...body,
          quotedTotal: shown.totalAmount,
        });
        expect(booked.status, JSON.stringify(booked.body)).toBe(201);
        const stored = await prisma.serviceBooking.findFirstOrThrow({
          where: { serviceId },
        });
        expect(Number(stored.totalAmount)).toBe(shown.totalAmount);
      },
    );

    it("still books an app that sends no quoted total", async () => {
      const serviceId = await makeService("one_time", 500);
      const booked = await post("/service/bookings", {
        serviceId,
        scheduledDate: at(50, 9),
        endDate: at(50, 12),
        location: "Manila",
      });
      expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    });
  });

  describe("gear", () => {
    // [rate, periods, units charged]: flat is one price for the booking,
    // whatever the quantity (api#859); one_time is still per unit.
    it.each([
      ["one_time", 1, 3],
      ["flat", 1, 1],
      ["hourly", 48, 3],
      ["daily", 2, 3],
      ["weekly", 1, 3],
    ])("%s is booked for its quote", async (rate, periods, units) => {
      const assetId = await makeAsset(rate, 33.35);
      const body = {
        assetId,
        startDate: at(60),
        endDate: at(62),
        quantity: 3,
      };
      const res = await get("/asset/bookings/price-preview", body);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const shown = res.body.data;
      expect(shown).toMatchObject({
        billingRate: rate,
        unitPrice: 33.35,
        periods,
        quantity: 3,
        itemsTotal: Math.round(3335 * units * periods) / 100,
      });
      addsUp(shown);
      const wrong = await post("/asset/bookings", {
        ...body,
        fulfillmentType: "pickup",
        quotedTotal: 1,
      });
      expect(wrong.body.code).toBe("PRICE_CHANGED");
      const booked = await post("/asset/bookings", {
        ...body,
        fulfillmentType: "pickup",
        quotedTotal: shown.totalAmount,
      });
      expect(booked.status, JSON.stringify(booked.body)).toBe(201);
      const stored = await prisma.assetBooking.findFirstOrThrow({
        where: { assetId },
      });
      expect(Number(stored.totalAmount)).toBe(shown.totalAmount);
      // Three units are still reserved, whatever was charged.
      expect(stored.quantity).toBe(3);
      const lines = await prisma.bookingPriceLine.findMany({
        where: { assetBookingId: stored.id },
      });
      expect(lines.map((l) => Number(l.units))).toEqual([units * periods]);
    });
  });

  describe("a venue", () => {
    it("is booked for its quote, and refused at another total", async () => {
      const dates = { startDate: at(70), endDate: at(72, -1) };
      const query = { venueId: ids.venue, ...dates, guestCount: 10 };
      const res = await get("/bookings/venue-price-preview", query);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const shown = res.body.data;
      expect(shown).toMatchObject({
        billingRate: "daily",
        unitPrice: 1000,
        periods: 2,
        itemsTotal: 2000,
        currency: "PHP",
        extraGuests: 0,
        extraGuestsAmount: 0,
      });
      addsUp(shown);
      await prisma.venue.update({
        where: { id: ids.venue },
        data: { extraGuestRate: 12.5 },
      });
      const over = await get("/bookings/venue-price-preview", {
        ...query,
        guestCount: 103,
      });
      expect(over.body.data).toMatchObject({
        extraGuests: 3,
        extraGuestsAmount: 75,
        itemsTotal: 2075,
        needsApproval: true,
      });
      const wrong = await post("/bookings/draft", { ...query, quotedTotal: 5 });
      expect(wrong.status).toBe(409);
      expect(wrong.body.code).toBe("PRICE_CHANGED");
      const booked = await post("/bookings/draft", {
        ...query,
        quotedTotal: shown.totalAmount,
      });
      expect(booked.status, JSON.stringify(booked.body)).toBe(201);
      expect(Number(booked.body.data.totalAmount)).toBe(shown.totalAmount);
    });
  });
});
