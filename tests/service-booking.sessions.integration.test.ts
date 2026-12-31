import { manilaDay } from "../src/utils/manila-day";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import BookingEditRequestSvc from "../src/modules/booking-edit-request/booking-edit-request.service";
import CalendarSvc from "../src/modules/calendar/calendar.service";
import BookingSvc from "../src/modules/booking/booking.service";
import { createTestToken } from "./setup";

/**
 * api#857: one service booking can hold several sessions. The customer pays
 * for the sessions, not the gaps, and the provider stays free in the gaps.
 */
describe("service booking sessions", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  // Whole Philippine days, well ahead and clear of the other booking tests.
  const base = Math.floor(Date.now() / DAY) * DAY + 400 * DAY - 8 * HOUR;
  const at = (days: number, hours = 0) =>
    new Date(base + days * DAY + hours * HOUR).toISOString();
  const session = (day: number, from: number, to: number) => ({
    startAt: at(day, from),
    endAt: at(day, to),
  });

  let foxer = "";
  let guest = "";
  let token = "";

  const api = (path: string) => `/api/v1${path}`;
  const preview = (query: object) =>
    request(app)
      .get(api("/service/bookings/price-preview"))
      .query(query)
      .set("Authorization", `Bearer ${token}`);
  const book = (body: object) =>
    request(app)
      .post(api("/service/bookings"))
      .set("Authorization", `Bearer ${token}`)
      .send({ location: "Manila", ...body });

  const makeUser = async (name: string, roles: string[]) =>
    (
      await prisma.user.create({
        data: {
          email: `sessions-${name}-${run}@test.com`,
          username: `sessions_${name}_${run}`,
          password: "pw",
          name: `Sessions ${name}`,
          isEmailVerified: true,
          roleType: roles as never,
        },
      })
    ).id;

  const makeService = async (billingRate: string, price = 100) =>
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

  beforeAll(async () => {
    foxer = await makeUser("foxer", ["providerFoxer"]);
    guest = await makeUser("guest", []);
    token = createTestToken(guest, `sessions-guest-${run}@test.com`, []);
  });

  afterAll(async () => {
    const both = { in: [foxer, guest] };
    await prisma.notification.deleteMany({ where: { userId: both } });
    // Sessions and price lines go with their booking.
    await prisma.serviceBooking.deleteMany({ where: { userId: guest } });
    await prisma.service.deleteMany({ where: { ownerId: foxer } });
    await prisma.user.deleteMany({ where: { id: both } });
  });

  it("charges an hourly service for its two evenings, not the day between", async () => {
    const serviceId = await makeService("hourly", 150);
    const sessions = [session(3, 18, 22), session(1, 18, 22)];

    const res = await preview({
      serviceId,
      sessions: JSON.stringify(sessions),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const shown = res.body.data;
    expect(shown).toMatchObject({
      billingRate: "hourly",
      periods: 8,
      itemsTotal: 1200,
      startAt: sessions[1].startAt,
      endAt: sessions[0].endAt,
      // In time order, whatever order they were sent in.
      sessions: [sessions[1], sessions[0]],
    });

    const booked = await book({
      serviceId,
      sessions,
      quotedTotal: shown.totalAmount,
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const stored = await prisma.serviceBooking.findUniqueOrThrow({
      where: { id: booked.body.data.id },
      include: {
        sessions: { orderBy: { position: "asc" } },
        priceLines: true,
      },
    });
    expect(Number(stored.totalAmount)).toBe(shown.totalAmount);
    expect(stored.scheduledDate.toISOString()).toBe(sessions[1].startAt);
    expect(stored.endDate?.toISOString()).toBe(sessions[0].endAt);
    expect(
      stored.sessions.map((s) => ({
        startAt: s.startAt.toISOString(),
        endAt: s.endAt.toISOString(),
      })),
    ).toEqual([sessions[1], sessions[0]]);
    expect(Number(stored.priceLines[0].units)).toBe(8);
    expect(booked.body.data.sessions).toHaveLength(2);
  });

  it("adds up a daily service's sessions and charges a one-time service once", async () => {
    const daily = await makeService("daily");
    const once = await makeService("one_time", 500);
    const sessions = JSON.stringify([session(10, 9, 12), session(12, 9, 12)]);

    const d = await preview({ serviceId: daily, sessions });
    expect(d.body.data).toMatchObject({ periods: 2, itemsTotal: 200 });
    const o = await preview({ serviceId: once, sessions });
    expect(o.body.data).toMatchObject({ periods: 1, itemsTotal: 500 });
  });

  it("charges weekly sessions in the same week as one week (api#916)", async () => {
    const weekly = await makeService("weekly", 7000);
    const sameWeek = JSON.stringify([
      session(100, 18, 20),
      session(102, 18, 20),
      session(105, 18, 20),
    ]);
    const one = await preview({ serviceId: weekly, sessions: sameWeek });
    expect(one.body.data).toMatchObject({ periods: 1, itemsTotal: 7000 });
    const twoWeeks = JSON.stringify([
      session(100, 18, 20),
      session(110, 18, 20),
    ]);
    const two = await preview({ serviceId: weekly, sessions: twoWeeks });
    expect(two.body.data).toMatchObject({ periods: 2, itemsTotal: 14000 });

    // Booked the same way, and stored as one period.
    const booked = await book({
      serviceId: weekly,
      sessions: JSON.parse(sameWeek),
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const row = await prisma.serviceBooking.findUniqueOrThrow({
      where: { id: booked.body.data.id },
      include: { priceLines: true, sessions: true },
    });
    expect(Number(row.priceLines[0].units)).toBe(1);
    // The stored charge is the one week the citizen was quoted.
    expect(Number(row.totalAmount)).toBe(Number(one.body.data.totalAmount));
    expect(Number(row.totalAmount)).toBeLessThan(14000);
    // Still reserved for the sessions only: the days between stay free.
    expect(row.sessions).toHaveLength(3);
    const between = await book({
      serviceId: await makeService("hourly"),
      sessions: [session(101, 18, 20)],
    });
    expect(between.status, JSON.stringify(between.body)).toBe(201);
  });

  it("leaves the provider free between sessions, and busy on them", async () => {
    const first = await makeService("hourly");
    const other = await makeService("hourly");
    const booked = await book({
      serviceId: first,
      sessions: [session(20, 18, 22), session(22, 18, 22)],
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);

    // The day between, on another of the provider's services.
    const between = await book({
      serviceId: other,
      scheduledDate: at(21, 18),
      endDate: at(21, 22),
    });
    expect(between.status, JSON.stringify(between.body)).toBe(201);

    // A session's own day is taken, on any of their services.
    const clash = await book({
      serviceId: other,
      sessions: [session(22, 9, 11)],
    });
    expect(clash.status).toBe(409);
    expect(clash.body.code).toBe("AVAILABILITY_CONFLICT");

    const availability = await request(app)
      .get(api("/service/bookings/availability"))
      .query({ serviceId: first, location: "Manila" })
      .set("Authorization", `Bearer ${token}`);
    const days = availability.body.data.bookedDates as string[];
    expect(days).toEqual(
      expect.arrayContaining([
        manilaDay(new Date(at(20))),
        manilaDay(new Date(at(22))),
      ]),
    );

    const calendar = await CalendarSvc.forViewer(
      foxer,
      new Date(at(19)),
      new Date(at(24)),
    );
    const firstEntries = calendar.filter((e) =>
      e.id.startsWith(`service-booking:${booked.body.data.id}`),
    );
    expect(firstEntries.map((e) => e.id)).toEqual([
      `service-booking:${booked.body.data.id}:owner:session-1`,
      `service-booking:${booked.body.data.id}:owner:session-2`,
    ]);
  });

  it("refuses sessions that can't be booked", async () => {
    const serviceId = await makeService("hourly");
    const refused = async (body: object, code?: string) => {
      const res = await book({ serviceId, ...body });
      expect(res.status, JSON.stringify(res.body)).toBe(400);
      if (code) expect(res.body.code).toBe(code);
    };
    await refused(
      { sessions: [session(30, 9, 12), session(30, 11, 14)] },
      "INVALID_SESSIONS",
    );
    await refused({ sessions: [session(31, 12, 9)] }, "INVALID_SESSIONS");
    await refused({ sessions: [] });
    await refused({
      sessions: Array.from({ length: 15 }, (_, i) => session(40 + i, 9, 10)),
    });
    await refused({ scheduledDate: at(32, 9), sessions: [session(32, 9, 10)] });
    await refused({});

    const badJson = await preview({ serviceId, sessions: "not json" });
    expect(badJson.status).toBe(400);
    expect(await prisma.serviceBooking.count({ where: { serviceId } })).toBe(0);
  });

  it("books an older app's one start and end as one session", async () => {
    const serviceId = await makeService("hourly");
    const booked = await book({
      serviceId,
      scheduledDate: at(60, 9),
      endDate: at(61, 12),
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const stored = await prisma.serviceBooking.findUniqueOrThrow({
      where: { id: booked.body.data.id },
      include: { sessions: true },
    });
    // Every hour of one stretch, as before.
    expect(Number(stored.totalAmount)).toBeGreaterThanOrEqual(2700);
    expect(stored.sessions).toHaveLength(1);
    expect(stored.sessions[0].startAt.toISOString()).toBe(at(60, 9));
    expect(stored.sessions[0].endAt.toISOString()).toBe(at(61, 12));
  });

  it("refuses one start and end for a booking of several sessions", async () => {
    const serviceId = await makeService("hourly");
    const booked = await book({
      serviceId,
      sessions: [session(70, 18, 22), session(72, 18, 22)],
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    await expect(
      BookingEditRequestSvc.preview({
        bookingKind: "service",
        bookingId: booked.body.data.id,
        requestedById: guest,
        proposedStartDate: at(71, 18),
      }),
    ).rejects.toMatchObject({ code: "SESSIONS_CHANGE_UNSUPPORTED" });

    // Over HTTP the refusal keeps its status and code (api#912).
    const res = await request(app)
      .post(api("/booking-edit-requests/preview"))
      .set("Authorization", `Bearer ${token}`)
      .send({
        bookingKind: "service",
        bookingId: booked.body.data.id,
        proposedStartDate: at(71, 18),
      });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      success: false,
      code: "SESSIONS_CHANGE_UNSUPPORTED",
    });
    // A plain refusal keeps its 400, with no code.
    const other = await request(app)
      .post(api("/booking-edit-requests/preview"))
      .set("Authorization", `Bearer ${token}`)
      .send({
        bookingKind: "service",
        bookingId: "00000000-0000-4000-8000-000000000912",
        proposedGuestCount: 3,
      });
    expect(other.status).toBe(400);
    expect(other.body.code).toBeUndefined();
  });

  it("warns of a clash only on a session's own time, and shows only that session", async () => {
    const serviceId = await makeService("hourly");
    const booked = await book({
      serviceId,
      sessions: [session(80, 18, 22), session(84, 18, 22)],
    });
    expect(booked.status, JSON.stringify(booked.body)).toBe(201);
    const id = booked.body.data.id;

    const between = await BookingSvc.getScheduleConflicts(
      guest,
      new Date(at(82, 10)),
      new Date(at(82, 14)),
    );
    expect(between.filter((c) => c.id === id)).toEqual([]);

    const onSecond = await BookingSvc.getScheduleConflicts(
      guest,
      new Date(at(84, 19)),
      new Date(at(84, 20)),
    );
    expect(onSecond.filter((c) => c.id === id)).toEqual([
      expect.objectContaining({
        startDate: at(84, 18),
        endDate: at(84, 22),
      }),
    ]);

    // A calendar window holding only the second session shows only it.
    const calendar = await CalendarSvc.forViewer(
      guest,
      new Date(at(83)),
      new Date(at(86)),
    );
    expect(
      calendar
        .filter((e) => e.id.startsWith(`service-booking:${id}`))
        .map((e) => e.id),
    ).toEqual([`service-booking:${id}:session-2`]);
  });
});
