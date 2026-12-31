import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";

/**
 * api#873 through the real services and database, with Stripe played by a
 * small in-memory account. An event change's price difference is applied once
 * whoever settles it (the app, Stripe's webhook, the sweep), the change and
 * its payment are saved together, and a change that can no longer be made is
 * refunded once through the refund queue.
 */
const stripeState = vi.hoisted(() => ({
  intents: new Map<
    string,
    { id: string; amount: number; status: string; metadata: object }
  >(),
  refunds: [] as { id: string; payment_intent: string; key?: string }[],
  /** What goes wrong with the next refund calls, in order. */
  trouble: [] as "refused"[],
  /** Runs while Stripe is making a payment. */
  whileCreating: null as null | (() => Promise<unknown>),
  n: 0,
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = {
      create: async (a: { amount: number; metadata: object }) => {
        const id = `pi_new_${Math.random().toString(36).slice(2)}`;
        const pi = {
          id,
          amount: a.amount,
          metadata: a.metadata,
          status: "requires_payment_method",
          client_secret: `${id}_secret`,
        };
        stripeState.intents.set(id, pi);
        await stripeState.whileCreating?.();
        return pi;
      },
      retrieve: async (id: string) => stripeState.intents.get(id),
      cancel: async (id: string) => {
        const pi = stripeState.intents.get(id)!;
        if (pi.status === "succeeded") throw new Error("already succeeded");
        pi.status = "canceled";
        return pi;
      },
    };
    refunds = {
      create: async (
        a: { payment_intent: string },
        o?: { idempotencyKey?: string },
      ) => {
        if (stripeState.trouble.shift() === "refused") {
          throw Object.assign(new Error("Stripe says refused"), {
            statusCode: 400,
            // Our balance is short: a refusal that passes by itself.
            code: "balance_insufficient",
          });
        }
        const known = stripeState.refunds.find(
          (r) => o?.idempotencyKey && r.key === o.idempotencyKey,
        );
        if (known) return { id: known.id, status: "succeeded" };
        const id = `re_873_${++stripeState.n}`;
        stripeState.refunds.push({
          id,
          payment_intent: a.payment_intent,
          key: o?.idempotencyKey,
        });
        return { id, status: "succeeded" };
      },
      retrieve: async (id: string) => ({ id, status: "succeeded" }),
      // Asked before a retry, so a refund made but not answered isn't made twice.
      list: async ({ payment_intent }: { payment_intent: string }) => ({
        data: stripeState.refunds
          .filter((r) => r.payment_intent === payment_intent)
          .map((r) => ({ ...r, status: "succeeded" })),
      }),
    };
  },
}));
vi.mock("../src/modules/payment/saved-cards.service", () => ({
  default: {
    customerFor: async () => null,
    withCustomer: async (pi: unknown) => pi,
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const EventEditSvc = (
  await import("../src/modules/event-transaction/event-edit.service")
).default;
const Payments = (await import("../src/modules/payment/payment.service"))
  .default;
const { sendRefund } = await import("../src/modules/refund/refund-outbox");

type Internals = {
  line(k: string, id: string, host: string): Promise<unknown>;
  listingsLike(
    k: string,
    row: unknown,
    host: string,
  ): Promise<{ itemId: string }[]>;
  priceReplacement(
    k: string,
    row: unknown,
    c: unknown,
  ): Promise<{ charge: Prisma.Decimal }>;
};
const internals = EventEditSvc as unknown as Internals;
const webhook = (pi: unknown) =>
  (
    Payments as unknown as {
      settleSucceededIntent(pi: unknown): Promise<void>;
    }
  ).settleSucceededIntent(pi);

describe("an event change's paid difference (api#873)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const users: string[] = [];
  const assets: string[] = [];
  let host = "";
  let citizen = "";
  let supplier = "";
  let n = 0;

  const person = async (tag: string) => {
    const u = await prisma.user.create({
      data: {
        email: `ev873_${tag}_${run}@test.com`,
        password: "pw",
        name: `Ev ${tag}`,
      },
    });
    users.push(u.id);
    return u.id;
  };
  const gear = async (price: number) => {
    const a = await prisma.asset.create({
      data: {
        ownerId: supplier,
        category: "lighting",
        name: `Light ${run} ${++n}`,
        description: "x",
        quantity: 5,
        // Cheaper than anything else in the category, so it is offered.
        price: new Prisma.Decimal(price),
        billingRate: "daily",
        status: "available",
      },
    });
    assets.push(a.id);
    return a.id;
  };

  /** A paid event booking whose declined light has a dearer replacement. */
  const proposed = async () => {
    const day = 86_400_000 * (100 + ++n * 3);
    const startAt = new Date(Date.now() + day);
    const endAt = new Date(startAt.getTime() + 4 * 3_600_000);
    const event = await prisma.event.create({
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
        eventId: event.id,
        userId: citizen,
        guestCount: 10,
        totalAmount: 1000,
        status: "confirmed",
        startAt,
        endAt,
      },
    });
    const old = await prisma.eventAssetTransaction.create({
      data: {
        eventId: event.id,
        bookingId: booking.id,
        assetId: await gear(0.01),
        providerId: supplier,
        agreedPrice: new Prisma.Decimal(0.01),
        status: "rejected",
        quantity: 1,
      },
    });
    const replacement = await gear(0.02);
    const row = await internals.line("asset", old.id, host);
    const candidate = (await internals.listingsLike("asset", row, host)).find(
      (c) => c.itemId === replacement,
    );
    expect(candidate, "the replacement is offered").toBeDefined();
    const { charge } = await internals.priceReplacement(
      "asset",
      row,
      candidate,
    );
    const delta = charge.sub(new Prisma.Decimal(0.01));
    expect(delta.gt(0), "the replacement costs more").toBe(true);
    const intent = `pi_873_${run}_${n}`;
    const proposal = await prisma.eventEditProposal.create({
      data: {
        eventId: event.id,
        bookingId: booking.id,
        proposedById: host,
        type: "swap",
        kind: "asset",
        replacesTransactionId: old.id,
        itemId: replacement,
        quantity: 1,
        currentPrice: new Prisma.Decimal(0.01),
        proposedPrice: charge,
        priceDelta: delta,
        expiresAt: new Date(Date.now() + 3_600_000),
        deltaPaymentIntentId: intent,
      },
    });
    // The citizen paid at Stripe.
    const pi = {
      id: intent,
      amount: delta.mul(100).toNumber(),
      status: "succeeded",
      metadata: { eventEditProposalId: proposal.id },
    };
    stripeState.intents.set(intent, pi);
    return { event, booking, proposal, intent, pi, replacement, delta };
  };

  const state = async (proposalId: string, intent: string) => ({
    proposal: await prisma.eventEditProposal.findUniqueOrThrow({
      where: { id: proposalId },
    }),
    payments: await prisma.payment.count({
      where: { providerReference: intent },
    }),
    refunds: await prisma.refund.findMany({
      where: { providerIntent: intent },
    }),
  });

  beforeAll(async () => {
    host = await person("host");
    citizen = await person("citizen");
    supplier = await person("supplier");
  });
  beforeEach(() => {
    stripeState.refunds.length = 0;
    stripeState.trouble.length = 0;
    stripeState.whileCreating = null;
  });

  /** The same change, accepted but with no payment begun yet. */
  const unpaid = async () => {
    const c = await proposed();
    await prisma.eventEditProposal.update({
      where: { id: c.proposal.id },
      data: { deltaPaymentIntentId: null },
    });
    stripeState.intents.delete(c.intent);
    return c;
  };
  const payable = (proposalId: string) =>
    [...stripeState.intents.values()].filter(
      (pi) =>
        (pi.metadata as { eventEditProposalId?: string })
          .eventEditProposalId === proposalId && pi.status !== "canceled",
    );

  afterAll(async () => {
    const events = await prisma.event.findMany({
      where: { clientId: citizen },
      select: { id: true },
    });
    const eventId = { in: events.map((e) => e.id) };
    await prisma.refund.deleteMany({ where: { booking: { userId: citizen } } });
    await prisma.payment.deleteMany({
      where: { invoice: { payerId: citizen } },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoice: { payerId: citizen } },
    });
    await prisma.invoice.deleteMany({ where: { payerId: citizen } });
    await prisma.eventEditProposal.deleteMany({ where: { eventId } });
    await prisma.eventAssetTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { userId: citizen } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.asset.deleteMany({ where: { id: { in: assets } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("leaves one payment to make when the citizen accepts twice at once", async () => {
    const c = await unpaid();
    // Both have asked Stripe before either is stored.
    let waiting = 0;
    let go = () => {};
    const both = new Promise<void>((r) => (go = r));
    stripeState.whileCreating = async () => {
      if (++waiting === 2) go();
      await both;
    };

    const answers = (await Promise.all([
      EventEditSvc.accept(citizen, c.proposal.id),
      EventEditSvc.accept(citizen, c.proposal.id),
    ])) as { clientSecret: string }[];

    const open = payable(c.proposal.id);
    expect(open).toHaveLength(1);
    expect(answers.map((a) => a.clientSecret)).toEqual([
      `${open[0].id}_secret`,
      `${open[0].id}_secret`,
    ]);
    const s = await state(c.proposal.id, open[0].id);
    expect(s.proposal.deltaPaymentIntentId).toBe(open[0].id);

    // Whoever pays, the change is made and the payment recorded.
    open[0].status = "succeeded";
    await webhook(open[0]);
    const after = await state(c.proposal.id, open[0].id);
    expect(after.proposal.status).toBe("accepted");
    expect(after.payments).toBe(1);
  });

  it("leaves nothing to pay when the host withdraws while the payment is made", async () => {
    const c = await unpaid();
    stripeState.whileCreating = () =>
      EventEditSvc.withdraw(host, c.proposal.id);

    await expect(
      EventEditSvc.accept(citizen, c.proposal.id),
    ).rejects.toMatchObject({ status: 409 });

    expect(payable(c.proposal.id)).toHaveLength(0);
  });

  it("is applied by Stripe's webhook alone when the app closed after paying", async () => {
    const c = await proposed();

    await webhook(c.pi);
    await webhook(c.pi); // Stripe repeats the event

    const s = await state(c.proposal.id, c.intent);
    expect(s.proposal.status).toBe("accepted");
    expect(s.proposal.appliedTransactionId).not.toBeNull();
    expect(s.payments).toBe(1);
    expect(s.refunds).toHaveLength(0);
    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: c.booking.id },
    });
    expect(booking.totalAmount.toString()).toBe(
      new Prisma.Decimal(1000).add(c.delta).toString(),
    );
  });

  it("is applied once when the app and the webhook arrive together", async () => {
    const c = await proposed();

    const answers = await Promise.allSettled([
      EventEditSvc.confirmPayment(citizen, c.proposal.id),
      webhook(c.pi),
      EventEditSvc.settlePayment(c.proposal.id),
    ]);

    expect(answers.map((a) => a.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "fulfilled",
    ]);
    const s = await state(c.proposal.id, c.intent);
    expect(s.proposal.status).toBe("accepted");
    expect(s.payments).toBe(1);
    expect(s.refunds).toHaveLength(0);
    expect(
      await prisma.eventAssetTransaction.count({
        where: { eventId: c.event.id, assetId: c.replacement },
      }),
    ).toBe(1);
  });

  it("is refunded once when the listing was taken, and never made for free later", async () => {
    const c = await proposed();
    await prisma.asset.update({
      where: { id: c.replacement },
      data: { status: "archived" },
    });

    await webhook(c.pi);
    await webhook(c.pi);
    await expect(
      EventEditSvc.confirmPayment(citizen, c.proposal.id),
    ).rejects.toMatchObject({ status: 409 });

    let s = await state(c.proposal.id, c.intent);
    expect(s.proposal.status).toBe("expired");
    expect(s.proposal.appliedTransactionId).toBeNull();
    expect(s.payments).toBe(0);
    expect(s.refunds).toHaveLength(1);
    expect(s.refunds[0].status).toBe("succeeded");
    expect(stripeState.refunds).toHaveLength(1);

    // The listing comes back: a repeated event still doesn't make the change.
    await prisma.asset.update({
      where: { id: c.replacement },
      data: { status: "available" },
    });
    await webhook(c.pi);
    s = await state(c.proposal.id, c.intent);
    expect(s.proposal.appliedTransactionId).toBeNull();
    expect(s.payments).toBe(0);
    expect(s.refunds).toHaveLength(1);
  });

  it("keeps a refund Stripe refused for a short balance owed, and sends it again later", async () => {
    const c = await proposed();
    await prisma.asset.update({
      where: { id: c.replacement },
      data: { status: "archived" },
    });
    stripeState.trouble.push("refused");

    await webhook(c.pi);

    let [refund] = (await state(c.proposal.id, c.intent)).refunds;
    expect(refund.status).toBe("pending");
    expect(refund.lastError).toContain("refused");
    expect(refund.status).not.toBe("failed");

    await prisma.refund.update({
      where: { id: refund.id },
      data: { nextAttemptAt: new Date(Date.now() - 1000) },
    });
    // What the refund sweep does for each refund that is due.
    await sendRefund(refund.id);

    [refund] = (await state(c.proposal.id, c.intent)).refunds;
    expect(refund.status).toBe("succeeded");
    expect(stripeState.refunds).toHaveLength(1);
  });

  it("is found and refunded by the sweep when it was withdrawn as it was paid", async () => {
    const c = await proposed();
    await prisma.eventEditProposal.update({
      where: { id: c.proposal.id },
      data: { status: "withdrawn" },
    });

    // Neither the app nor the webhook got through; the sweep runs later.
    await EventEditSvc.settleUnsettledPaid(new Date(Date.now() + 15 * 60_000));
    await EventEditSvc.settleUnsettledPaid(new Date(Date.now() + 20 * 60_000));

    const s = await state(c.proposal.id, c.intent);
    expect(s.proposal.appliedTransactionId).toBeNull();
    expect(s.payments).toBe(0);
    expect(s.refunds).toHaveLength(1);
    expect(stripeState.refunds).toHaveLength(1);
  });

  it("refunds a payment that doesn't match the change, and makes no change", async () => {
    const c = await proposed();
    c.pi.amount += 1; // a cent more than the difference

    await webhook(c.pi);
    await webhook(c.pi);

    const s = await state(c.proposal.id, c.intent);
    expect(s.proposal.appliedTransactionId).toBeNull();
    expect(s.payments).toBe(0);
    expect(s.refunds).toHaveLength(1);
    expect(s.refunds[0].amount.toString()).toBe(
      new Prisma.Decimal(c.pi.amount).div(100).toString(),
    );
    expect(stripeState.refunds).toHaveLength(1);
  });

  it("refunds instead of changing a booking cancelled while it was settled", async () => {
    const c = await proposed();
    const svc = EventEditSvc as unknown as {
      prepare: (...a: unknown[]) => Promise<unknown>;
    };
    const original = svc.prepare.bind(EventEditSvc);
    const spy = vi.spyOn(svc, "prepare").mockImplementation(async (...a) => {
      const prepared = await original(...a);
      // The citizen cancels after the booking was read, before the change.
      await prisma.booking.update({
        where: { id: c.booking.id },
        data: { status: "cancelled" },
      });
      return prepared;
    });
    try {
      await webhook(c.pi);
    } finally {
      spy.mockRestore();
    }

    const s = await state(c.proposal.id, c.intent);
    expect(s.proposal.appliedTransactionId).toBeNull();
    expect(s.payments).toBe(0);
    expect(s.refunds).toHaveLength(1);
    expect(
      await prisma.eventAssetTransaction.count({
        where: { eventId: c.event.id, assetId: c.replacement },
      }),
    ).toBe(0);
  });

  it("reaches a newer paid change behind many that have nothing left to do", async () => {
    const base = await proposed();
    // 55 older changes whose payments were never taken (cancelled intents).
    for (let i = 0; i < 55; i++) {
      const intent = `pi_873_${run}_dead_${i}`;
      stripeState.intents.set(intent, {
        id: intent,
        amount: 1,
        status: "canceled",
        metadata: {},
      });
      await prisma.eventEditProposal.create({
        data: {
          eventId: base.event.id,
          bookingId: base.booking.id,
          proposedById: host,
          type: "swap",
          kind: "asset",
          replacesTransactionId: base.proposal.replacesTransactionId,
          itemId: base.replacement,
          quantity: 1,
          currentPrice: new Prisma.Decimal(0.01),
          proposedPrice: new Prisma.Decimal(0.02),
          priceDelta: new Prisma.Decimal(0.01),
          expiresAt: new Date(Date.now() - 3_600_000),
          status: "expired",
          deltaPaymentIntentId: intent,
        },
      });
    }
    // The base change was withdrawn as it was paid; it sorts after the rest.
    await prisma.eventEditProposal.update({
      where: { id: base.proposal.id },
      data: { status: "withdrawn" },
    });

    await EventEditSvc.settleUnsettledPaid(new Date(Date.now() + 15 * 60_000));

    const s = await state(base.proposal.id, base.intent);
    expect(s.refunds).toHaveLength(1);
    expect(
      await prisma.eventEditProposal.count({
        where: {
          eventId: base.event.id,
          status: "expired",
          settleCheckedAt: { not: null },
        },
      }),
    ).toBe(55);
  });
});
