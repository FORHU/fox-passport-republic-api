import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";

/**
 * api#910: a service booking of several sessions changes session by session.
 * It is charged or given back exactly the difference in the sessions' own
 * time, never the gaps, and each new session must be free. Stripe is a small
 * in-memory account here.
 */
const stripeState = vi.hoisted(() => ({
  intents: new Map<
    string,
    {
      id: string;
      amount: number;
      currency: string;
      status: string;
      client_secret: string;
      metadata: Record<string, string>;
    }
  >(),
  keys: new Map<string, string>(),
  charges: new Map<string, { amount: number; refunded: number }>(),
  refunds: [] as { id: string; payment_intent: string; amount: number }[],
  n: 0,
}));
const stripeApi = vi.hoisted(() => ({
  paymentIntents: {
    create: async (
      a: { amount: number; currency: string; metadata: Record<string, string> },
      o?: { idempotencyKey?: string },
    ) => {
      const s = stripeState;
      const known = o?.idempotencyKey && s.keys.get(o.idempotencyKey);
      if (known) return s.intents.get(known);
      const id = `pi_sessions_${Date.now()}_${++s.n}`;
      const pi = {
        id,
        amount: a.amount,
        currency: a.currency,
        status: "requires_payment_method",
        client_secret: `${id}_secret`,
        metadata: a.metadata,
      };
      s.intents.set(id, pi);
      if (o?.idempotencyKey) s.keys.set(o.idempotencyKey, id);
      return pi;
    },
    retrieve: async (id: string) => stripeState.intents.get(id),
    cancel: async (id: string) => {
      const pi = stripeState.intents.get(id)!;
      pi.status = "canceled";
      return pi;
    },
  },
  refunds: {
    create: async (
      a: { payment_intent: string; amount?: number },
      o?: { idempotencyKey?: string },
    ) => {
      const s = stripeState;
      const known =
        o?.idempotencyKey && s.keys.get(`refund:${o.idempotencyKey}`);
      if (known) return { id: known, status: "succeeded" };
      const charge = s.charges.get(a.payment_intent);
      if (!charge) throw new Error("No such charge");
      const amount = a.amount ?? charge.amount - charge.refunded;
      charge.refunded += amount;
      const id = `re_sessions_${Date.now()}_${++s.n}`;
      s.refunds.push({ id, payment_intent: a.payment_intent, amount });
      if (o?.idempotencyKey) s.keys.set(`refund:${o.idempotencyKey}`, id);
      return { id, status: "succeeded", amount };
    },
    list: async ({ payment_intent }: { payment_intent: string }) => ({
      data: stripeState.refunds.filter(
        (r) => r.payment_intent === payment_intent,
      ),
    }),
    retrieve: async (id: string) =>
      stripeState.refunds.find((r) => r.id === id)!,
  },
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = stripeApi.paymentIntents;
    refunds = stripeApi.refunds;
    checkout = { sessions: { create: vi.fn(), expire: vi.fn() } };
    transfers = { create: vi.fn(), createReversal: vi.fn(), list: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const Edits = (
  await import("../src/modules/booking-edit-request/booking-edit-request.service")
).default;
const app = (await import("../src/app")).default;
const Services = (
  await import("../src/modules/service-booking/service-booking.service")
).default;

describe("changing a booking of several sessions (api#910)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  // Whole UTC days, well ahead and clear of the other booking tests.
  const base = Math.floor(Date.now() / DAY) * DAY + 500 * DAY;
  let slot = 0;
  const at = (day: number, hours = 0) =>
    new Date(base + day * DAY + hours * HOUR).toISOString();
  /** An evening, 18:00 to 22:00: four hours. */
  const evening = (day: number) => ({
    startAt: at(day, 18),
    endAt: at(day, 22),
  });

  let foxer = "";
  let guest = "";
  let other = "";
  let policy = "";

  const makeUser = async (name: string) =>
    (
      await prisma.user.create({
        data: {
          email: `sesschange-${name}-${run}@test.com`,
          username: `sesschange_${name}_${run}`,
          password: "pw",
          name: `Session change ${name}`,
          isEmailVerified: true,
        },
      })
    ).id;

  const makeService = async (
    billingRate = "hourly",
    price = 150,
    policyId = policy,
  ) =>
    (
      await prisma.service.create({
        data: {
          ownerId: foxer,
          category: "entertainment",
          name: `Evening act ${run} ${++slot}`,
          description: "An act",
          price,
          billingRate: billingRate as never,
          status: "available",
          cancellationPolicyId: policyId,
        },
      })
    ).id;

  /** The booking's own card payment, as its success page records it. */
  const pay = async (id: string) => {
    const intent = `pi_own_${run}_${++stripeState.n}`;
    const b = await prisma.serviceBooking.update({
      where: { id },
      data: {
        status: "confirmed",
        paymentStatus: "paid",
        paymentTransactionId: intent,
      },
    });
    stripeState.charges.set(intent, {
      amount: b.totalAmount.mul(100).toNumber(),
      refunded: 0,
    });
    await prisma.payment.create({
      data: {
        serviceBookingId: id,
        amount: b.totalAmount,
        method: "stripe",
        providerReference: intent,
        status: "paid",
        paidAt: new Date(),
      },
    });
    return intent;
  };

  /** A paid booking of the given evenings. */
  const booked = async (days: number[], who = guest, serviceId?: string) => {
    const id = serviceId ?? (await makeService());
    const booking = await Services.create({
      serviceId: id,
      userId: who,
      sessions: days.map(evening),
      location: "Manila",
    });
    await pay(booking.id);
    return { serviceId: id, id: booking.id };
  };

  const change = (bookingId: string, input: Record<string, unknown>) =>
    Edits.create({
      bookingKind: "service",
      bookingId,
      requestedById: guest,
      ...input,
    } as Parameters<typeof Edits.create>[0]);

  const stored = (id: string) =>
    prisma.serviceBooking.findUniqueOrThrow({
      where: { id },
      include: { sessions: { orderBy: { position: "asc" } } },
    });
  const iso = (b: Awaited<ReturnType<typeof stored>>) =>
    b.sessions.map((s) => ({
      startAt: s.startAt.toISOString(),
      endAt: s.endAt.toISOString(),
    }));

  beforeAll(async () => {
    foxer = await makeUser("foxer");
    guest = await makeUser("guest");
    other = await makeUser("other");
    policy = (
      await prisma.cancellationPolicy.create({
        data: {
          name: `Half back ${run}`,
          rules: { create: [{ hoursBeforeEvent: 0, refundPercent: 50 }] },
        },
      })
    ).id;
  });
  beforeEach(() => {
    stripeState.refunds.length = 0;
  });

  afterAll(async () => {
    const people = { in: [foxer, guest, other] };
    await prisma.notification.deleteMany({ where: { userId: people } });
    const ids = (
      await prisma.serviceBooking.findMany({
        where: { userId: people },
        select: { id: true },
      })
    ).map((b) => b.id);
    await prisma.refund.deleteMany({
      where: { serviceBookingId: { in: ids } },
    });
    await prisma.payment.deleteMany({
      where: { serviceBookingId: { in: ids } },
    });
    await prisma.bookingEditRequest.deleteMany({
      where: { serviceBookingId: { in: ids } },
    });
    await prisma.serviceBooking.deleteMany({ where: { id: { in: ids } } });
    await prisma.service.deleteMany({ where: { ownerId: foxer } });
    await prisma.cancellationPolicy.deleteMany({
      where: { name: { endsWith: run } },
    });
    await prisma.user.deleteMany({ where: { id: people } });
  });

  it("moves one session into the gap for nothing, and frees its old evening", async () => {
    const b = await booked([10, 14]);
    const before = await stored(b.id);

    const req = await change(b.id, {
      proposedSessions: [evening(10), evening(12)],
    });
    expect(Number(req.priceDelta)).toBe(0);
    expect(req.proposedStartDate?.toISOString()).toBe(at(10, 18));
    expect(req.proposedEndDate?.toISOString()).toBe(at(12, 22));

    await Edits.approve(req.id, foxer);
    const after = await stored(b.id);
    expect(iso(after)).toEqual([evening(10), evening(12)]);
    expect(after.scheduledDate.toISOString()).toBe(at(10, 18));
    expect(after.endDate?.toISOString()).toBe(at(12, 22));
    expect(Number(after.totalAmount)).toBe(Number(before.totalAmount));

    // The evening it left is free again, for anyone.
    const next = await Services.create({
      serviceId: b.serviceId,
      userId: other,
      sessions: [evening(14)],
      location: "Manila",
    });
    expect(next.id).toBeTruthy();
  });

  it("charges an added session for its own four hours only", async () => {
    const b = await booked([20, 22]);
    const before = await stored(b.id);

    const quote = await Edits.preview({
      bookingKind: "service",
      bookingId: b.id,
      requestedById: guest,
      proposedSessions: [evening(20), evening(22), evening(26)],
    });
    // Four hours at 150, not the days between.
    expect(quote.added.itemsAmount).toBe(600);
    expect(quote.removed.totalAmount).toBe(0);
    expect(quote.priceDelta).toBe(quote.added.totalAmount);
    expect(quote.sessions).toEqual([evening(20), evening(22), evening(26)]);

    const req = await change(b.id, {
      proposedSessions: [evening(26), evening(20), evening(22)],
      quotedDelta: quote.priceDelta,
    });
    const { deltaPaymentIntentId } = await Edits.approve(req.id, foxer);
    expect(stripeState.intents.get(deltaPaymentIntentId!)!.amount).toBe(
      Math.round(quote.priceDelta * 100),
    );
    // Nothing changes until it is paid.
    expect(iso(await stored(b.id))).toEqual([evening(20), evening(22)]);

    const pi = stripeState.intents.get(deltaPaymentIntentId!)!;
    pi.status = "succeeded";
    stripeState.charges.set(pi.id, { amount: pi.amount, refunded: 0 });
    await Edits.confirmDeltaPayment(req.id, guest);

    const after = await stored(b.id);
    expect(iso(after)).toEqual([evening(20), evening(22), evening(26)]);
    expect(after.endDate?.toISOString()).toBe(at(26, 22));
    expect(Number(after.totalAmount)).toBeCloseTo(
      Number(before.totalAmount) + quote.priceDelta,
      2,
    );
  });

  it("counts a daily service's sessions one by one, as booking does", async () => {
    const serviceId = await makeService("daily", 1000);
    const b = await booked([34, 36], guest, serviceId);
    // Each evening is a day, though the two add up to eight hours.
    const added = await Edits.preview({
      bookingKind: "service",
      bookingId: b.id,
      requestedById: guest,
      proposedSessions: [evening(34), evening(36), evening(38)],
    });
    expect(added.added.itemsAmount).toBe(1000);
    const removed = await Edits.preview({
      bookingKind: "service",
      bookingId: b.id,
      requestedById: guest,
      proposedSessions: [evening(34)],
    });
    expect(removed.removed.itemsAmount).toBe(500);
  });

  it("removes the last-but-one session and gives back its share under the policy", async () => {
    const b = await booked([30, 32]);
    const before = await stored(b.id);

    const req = await change(b.id, { proposedSessions: [evening(30)] });
    const quote = req.priceQuote as unknown as {
      removed: {
        itemsAmount: number;
        refundPercent: number;
        totalAmount: number;
      };
      priceDelta: number;
    };
    // Half of the 600 its four hours cost, as the policy gives back.
    expect(quote.removed.refundPercent).toBe(50);
    expect(quote.removed.itemsAmount).toBe(300);
    expect(quote.priceDelta).toBe(-quote.removed.totalAmount);

    await Edits.approve(req.id, foxer);
    const after = await stored(b.id);
    expect(iso(after)).toEqual([evening(30)]);
    expect(after.endDate?.toISOString()).toBe(at(30, 22));
    expect(Number(after.totalAmount)).toBeCloseTo(
      Number(before.totalAmount) + quote.priceDelta,
      2,
    );
    expect(stripeState.refunds.map((r) => r.amount)).toEqual([
      Math.round(-quote.priceDelta * 100),
    ]);
  });

  it("refuses a session that clashes with another booking of the provider", async () => {
    const theirs = await booked([42], other);
    const b = await booked([40, 44]);

    await expect(
      change(b.id, { proposedSessions: [evening(40), evening(42)] }),
    ).rejects.toMatchObject({ code: "AVAILABILITY_CONFLICT" });
    // The same evening on another of the provider's services is taken too.
    const sameFoxer = await booked([46, 48]);
    await expect(
      change(sameFoxer.id, { proposedSessions: [evening(42), evening(48)] }),
    ).rejects.toMatchObject({ code: "AVAILABILITY_CONFLICT" });
    expect(theirs.id).toBeTruthy();
    expect(
      await prisma.bookingEditRequest.count({
        where: { serviceBookingId: { in: [b.id, sameFoxer.id] } },
      }),
    ).toBe(0);
  });

  it("refuses sessions that can't be booked, and one start and end for several", async () => {
    const b = await booked([50, 52]);
    await expect(
      change(b.id, {
        proposedSessions: [
          { startAt: at(50, 18), endAt: at(50, 22) },
          { startAt: at(50, 21), endAt: at(50, 23) },
        ],
      }),
    ).rejects.toMatchObject({ code: "INVALID_SESSIONS" });
    await expect(
      change(b.id, {
        proposedSessions: [evening(50)],
        proposedStartDate: at(50, 18),
      }),
    ).rejects.toMatchObject({ code: "INVALID_SESSIONS" });
    await expect(
      change(b.id, { proposedStartDate: at(51, 18) }),
    ).rejects.toMatchObject({ code: "SESSIONS_CHANGE_UNSUPPORTED" });
    // A new session needs the same notice as a date change.
    const soon = new Date(Date.now() + 3 * HOUR);
    await expect(
      change(b.id, {
        proposedSessions: [
          evening(50),
          evening(52),
          {
            startAt: soon.toISOString(),
            endAt: new Date(soon.getTime() + HOUR).toISOString(),
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "RESCHEDULE_NOTICE" });
  });

  it("refuses an end before the start on a one-session booking", async () => {
    const b = await booked([62]);
    // A later start with no end would leave the old end before it.
    await expect(
      change(b.id, { proposedStartDate: at(63, 18) }),
    ).rejects.toThrow("The end can't be before the start");
    await expect(
      change(b.id, {
        proposedStartDate: at(62, 18),
        proposedEndDate: at(62, 17),
      }),
    ).rejects.toThrow("The end can't be before the start");
  });

  it("shifts a session by an hour over its own old time", async () => {
    const b = await booked([64, 66]);
    const req = await change(b.id, {
      proposedSessions: [
        { startAt: at(64, 19), endAt: at(64, 23) },
        evening(66),
      ],
    });
    expect(Number(req.priceDelta)).toBe(0);
    await Edits.approve(req.id, foxer);
    expect(iso(await stored(b.id))[0]).toEqual({
      startAt: at(64, 19),
      endAt: at(64, 23),
    });
  });

  it("prices added sessions in today's unit, one by one, when the rate changed", async () => {
    const serviceId = await makeService("hourly", 150);
    const b = await booked([68, 70], guest, serviceId);
    await prisma.service.update({
      where: { id: serviceId },
      data: { billingRate: "daily", price: 1000 },
    });
    const quote = await Edits.preview({
      bookingKind: "service",
      bookingId: b.id,
      requestedById: guest,
      proposedSessions: [evening(68), evening(70), evening(72), evening(74)],
    });
    // Two more evenings: two days today, not the eight hours they add up to.
    expect(quote.added.itemsAmount).toBe(2000);
  });

  it("keeps a session that has started", async () => {
    const b = await booked([76, 78]);
    const started = {
      startAt: new Date(Date.now() - HOUR),
      endAt: new Date(Date.now() + HOUR),
    };
    await prisma.serviceBookingSession.updateMany({
      where: { bookingId: b.id, position: 0 },
      data: started,
    });
    await prisma.serviceBooking.update({
      where: { id: b.id },
      data: { scheduledDate: started.startAt },
    });
    await expect(
      change(b.id, { proposedSessions: [evening(78)] }),
    ).rejects.toMatchObject({ code: "CHANGE_TOO_LATE" });
    // Cutting it short is a reduction, as on a one-session booking.
    const req = await change(b.id, {
      proposedSessions: [
        {
          startAt: started.startAt.toISOString(),
          endAt: new Date(started.endAt.getTime() - 30 * 60_000).toISOString(),
        },
        evening(78),
      ],
    });
    expect(Number(req.priceDelta)).toBeLessThanOrEqual(0);
  });

  it("gives an older booking without session rows the sessions it asks for", async () => {
    const b = await booked([80]);
    await prisma.serviceBookingSession.deleteMany({
      where: { bookingId: b.id },
    });
    const quote = await Edits.preview({
      bookingKind: "service",
      bookingId: b.id,
      requestedById: guest,
      proposedSessions: [evening(80), evening(82)],
    });
    expect(quote.added.itemsAmount).toBe(600);
    expect(quote.sessions).toEqual([evening(80), evening(82)]);
    const req = await change(b.id, {
      proposedSessions: [evening(80), evening(82)],
    });
    const { deltaPaymentIntentId } = await Edits.approve(req.id, foxer);
    const pi = stripeState.intents.get(deltaPaymentIntentId!)!;
    pi.status = "succeeded";
    stripeState.charges.set(pi.id, { amount: pi.amount, refunded: 0 });
    await Edits.confirmDeltaPayment(req.id, guest);
    expect(iso(await stored(b.id))).toEqual([evening(80), evening(82)]);
  });

  it("refunds each removed session under the policy from its own start", async () => {
    // Everything back a week ahead, half within the week, nothing once started.
    const tiered = (
      await prisma.cancellationPolicy.create({
        data: {
          name: `Tiered ${run}`,
          rules: {
            create: [
              { hoursBeforeEvent: 168, refundPercent: 100 },
              { hoursBeforeEvent: 0, refundPercent: 50 },
            ],
          },
        },
      })
    ).id;
    try {
      const serviceId = await makeService("hourly", 150, tiered);
      const b = await booked([90, 92, 94], guest, serviceId);
      // The first evening has started; the second is three days away.
      const now = Date.now();
      const first = {
        startAt: new Date(now - HOUR),
        endAt: new Date(now + 3 * HOUR),
      };
      const soon = {
        startAt: new Date(now + 3 * DAY),
        endAt: new Date(now + 3 * DAY + 4 * HOUR),
      };
      await prisma.serviceBookingSession.update({
        where: { bookingId_position: { bookingId: b.id, position: 0 } },
        data: first,
      });
      await prisma.serviceBookingSession.update({
        where: { bookingId_position: { bookingId: b.id, position: 1 } },
        data: soon,
      });
      await prisma.serviceBooking.update({
        where: { id: b.id },
        data: { scheduledDate: first.startAt },
      });
      const keep = {
        startAt: first.startAt.toISOString(),
        endAt: first.endAt.toISOString(),
      };

      // The far evening alone: all of it back, though the booking has started.
      const far = await Edits.preview({
        bookingKind: "service",
        bookingId: b.id,
        requestedById: guest,
        proposedSessions: [
          keep,
          {
            startAt: soon.startAt.toISOString(),
            endAt: soon.endAt.toISOString(),
          },
        ],
      });
      expect(far.removed.refundPercent).toBe(100);
      expect(far.removed.itemsAmount).toBe(600);

      // Both: half of the near one and all of the far one, 300 + 600.
      const req = await change(b.id, { proposedSessions: [keep] });
      const quote = req.priceQuote as unknown as {
        removed: { itemsAmount: number; refundPercent: number };
        lines: { kind: string; refundPercent: number | null }[];
      };
      expect(quote.removed.itemsAmount).toBe(900);
      expect(quote.removed.refundPercent).toBe(75);
      expect(
        quote.lines
          .filter((l) => l.kind === "reduction")
          .map((l) => l.refundPercent),
      ).toEqual([50, 100]);
      await Edits.approve(req.id, foxer);
      const after = await stored(b.id);
      expect(after.sessions).toHaveLength(1);
      expect(stripeState.refunds.map((r) => r.amount)).toEqual([
        Math.round(-Number(req.priceDelta) * 100),
      ]);
    } finally {
      await prisma.service.updateMany({
        where: { cancellationPolicyId: tiered },
        data: { cancellationPolicyId: policy },
      });
    }
  });

  it("checks the sessions sent over HTTP", async () => {
    const b = await booked([84, 86]);
    const token = createTestToken(
      guest,
      `sesschange-guest-${run}@test.com`,
      [],
    );
    const send = (body: object) =>
      request(app)
        .post("/api/v1/booking-edit-requests/preview")
        .set("Authorization", `Bearer ${token}`)
        .send({ bookingKind: "service", bookingId: b.id, ...body });
    expect(
      (
        await send({
          proposedSessions: [{ startAt: "soon", endAt: at(84, 22) }],
        })
      ).status,
    ).toBe(400);
    expect((await send({ proposedSessions: [] })).status).toBe(400);
    const ok = await send({ proposedSessions: [evening(84), evening(88)] });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.data.priceDelta).toBe(0);
    const asGear = await request(app)
      .post("/api/v1/booking-edit-requests/preview")
      .set("Authorization", `Bearer ${token}`)
      .send({
        bookingKind: "asset",
        bookingId: b.id,
        proposedSessions: [evening(84)],
      });
    expect(asGear.status).toBe(400);
  });

  it("still moves a one-session booking by its dates, session and all", async () => {
    const b = await booked([60]);
    const req = await change(b.id, {
      proposedStartDate: at(61, 18),
      proposedEndDate: at(61, 22),
    });
    expect(Number(req.priceDelta)).toBe(0);
    expect(req.proposedSessions).toBeNull();
    await Edits.approve(req.id, foxer);
    const after = await stored(b.id);
    expect(iso(after)).toEqual([evening(61)]);
    expect(after.scheduledDate.toISOString()).toBe(at(61, 18));
  });
});
