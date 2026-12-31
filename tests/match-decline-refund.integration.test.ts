import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import "./setup";
import { prisma } from "../src/utils/prisma";

/**
 * A match can be paid as soon as it is requested, so declining it may owe the
 * client their money. Through the real services and database, with Stripe
 * played in memory: everything paid goes back once, also when Stripe doesn't
 * answer at that moment.
 */
const stripeState = vi.hoisted(() => ({
  refunds: [] as { id: string; intent: string; amount: number; key?: string }[],
  down: false,
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { cancel: vi.fn(), create: vi.fn(), retrieve: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
    refunds = {
      create: async (
        a: { payment_intent: string; amount: number },
        o?: { idempotencyKey?: string },
      ) => {
        if (stripeState.down) throw new Error("connection lost");
        const known = stripeState.refunds.find(
          (r) => o?.idempotencyKey && r.key === o.idempotencyKey,
        );
        if (known) return { id: known.id, status: "succeeded" };
        const id = `re_md_${Math.random().toString(36).slice(2)}`;
        stripeState.refunds.push({
          id,
          intent: a.payment_intent,
          amount: a.amount,
          key: o?.idempotencyKey,
        });
        return { id, status: "succeeded" };
      },
      list: async () => ({ data: [] }),
      retrieve: async (id: string) => ({ id, status: "succeeded" }),
    };
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

import MatchSvc from "../src/modules/match/match.service";
import PaymentRepo from "../src/modules/payment/payment.repository";
import { sendRefund } from "../src/modules/refund/refund-outbox";

describe("declining a paid match", () => {
  const run = Math.random().toString(36).slice(2, 8);
  let foxer = "";
  let client = "";
  let n = 0;

  const paidMatch = async (amounts: number[]) => {
    const total = amounts.reduce((a, b) => a + b, 0);
    const startAt = new Date(Date.now() + (30 + ++n) * 86_400_000);
    const endAt = new Date(startAt.getTime() + 4 * 3_600_000);
    const event = await prisma.event.create({
      data: {
        clientId: client,
        organizerId: foxer,
        name: `Match ${run} ${n}`,
        description: "x",
        eventCategory: "corporate",
        startAt,
        endAt,
        guestCount: 5,
        totalAmount: total,
        requestStatus: "pending",
      },
    });
    const intents = amounts.map((_, i) => `pi_md_${run}_${n}_${i}`);
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: client,
        guestCount: 5,
        totalAmount: total,
        status: "confirmed",
        startAt,
        endAt,
        stripePaymentId: intents[0],
      },
    });
    for (const [i, amount] of amounts.entries()) {
      await PaymentRepo.createPayment({
        bookingId: booking.id,
        amount,
        currency: "PHP",
        method: "stripe",
        paymentType: "full",
        paymentStatus: "paid",
        transactionId: intents[i],
        paidAt: new Date(),
      });
    }
    return { eventId: event.id, bookingId: booking.id, intents };
  };
  const after = async (m: { eventId: string; bookingId: string }) => ({
    booking: (
      await prisma.booking.findUniqueOrThrow({ where: { id: m.bookingId } })
    ).status,
    request: (
      await prisma.event.findUniqueOrThrow({ where: { id: m.eventId } })
    ).requestStatus,
    refunds: await prisma.refund.findMany({
      where: { bookingId: m.bookingId },
    }),
  });
  const sent = (intents: string[]) =>
    stripeState.refunds
      .filter((r) => intents.includes(r.intent))
      .map((r) => [r.intent, r.amount]);

  beforeAll(async () => {
    const person = async (tag: string) =>
      (
        await prisma.user.create({
          data: {
            email: `md_${tag}_${run}@test.com`,
            password: "pw",
            name: tag,
          },
        })
      ).id;
    foxer = await person("foxer");
    client = await person("client");
  });
  beforeEach(() => {
    stripeState.down = false;
  });
  afterAll(async () => {
    const invoice = { payerId: client };
    await prisma.refund.deleteMany({ where: { booking: { userId: client } } });
    await prisma.payment.deleteMany({ where: { invoice } });
    await prisma.invoiceItem.deleteMany({ where: { invoice } });
    await prisma.invoice.deleteMany({ where: invoice });
    await prisma.booking.deleteMany({ where: { userId: client } });
    await prisma.event.deleteMany({ where: { clientId: client } });
    await prisma.user.deleteMany({ where: { id: { in: [foxer, client] } } });
  });

  it("gives back every payment, not only the first", async () => {
    const m = await paidMatch([1000, 250.5]);

    await MatchSvc.declineMatch(m.eventId, foxer, "Booked elsewhere");

    expect(sent(m.intents).sort()).toEqual([
      [m.intents[0], 100000],
      [m.intents[1], 25050],
    ]);
    const s = await after(m);
    expect(s.booking).toBe("cancelled");
    expect(s.request).toBe("rejected");
    expect(s.refunds.map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
  });

  it("still owes the money when Stripe doesn't answer, and sends it later", async () => {
    const m = await paidMatch([1000]);
    stripeState.down = true;

    await MatchSvc.declineMatch(m.eventId, foxer);

    const s = await after(m);
    expect(s.booking).toBe("cancelled");
    expect(s.refunds).toHaveLength(1);
    expect(s.refunds[0].amount.toNumber()).toBe(1000);
    expect(s.refunds[0].status).toBe("pending");
    expect(sent(m.intents)).toEqual([]);

    // What the refund sweep does.
    stripeState.down = false;
    await prisma.refund.update({
      where: { id: s.refunds[0].id },
      data: { nextAttemptAt: new Date(0) },
    });
    await sendRefund(s.refunds[0].id);
    expect(sent(m.intents)).toEqual([[m.intents[0], 100000]]);
  });

  it("refunds once when it is declined twice at once", async () => {
    const m = await paidMatch([1000]);

    await Promise.allSettled([
      MatchSvc.declineMatch(m.eventId, foxer),
      MatchSvc.declineMatch(m.eventId, foxer),
    ]);

    expect(sent(m.intents)).toEqual([[m.intents[0], 100000]]);
    expect((await after(m)).refunds).toHaveLength(1);
  });

  it("finishes a decline that stopped before the refund", async () => {
    const m = await paidMatch([1000]);
    await prisma.event.update({
      where: { id: m.eventId },
      data: { requestStatus: "rejected" },
    });

    await MatchSvc.declineMatch(m.eventId, foxer);

    expect(sent(m.intents)).toEqual([[m.intents[0], 100000]]);
    expect((await after(m)).booking).toBe("cancelled");
    // Nothing left to do: refused as before.
    await expect(MatchSvc.declineMatch(m.eventId, foxer)).rejects.toMatchObject(
      { status: 409 },
    );
  });
});
