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
 * api#922: an Event paid through event checkout, one of whose Suppliers is then
 * replaced. The new line is on no invoice, so cancelling used to skip it (or to
 * refund the declined line it replaced, at the old price) and its commission
 * was never paid. The swap itself runs through the real service.
 */
const stripeState = vi.hoisted(() => ({
  intents: new Map<string, { id: string; amount: number; status: string }>(),
  refunds: [] as { intent: string; amount: number }[],
  n: 0,
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = {
      create: async (a: { amount: number }) => {
        const pi = {
          id: `pi_922_${Math.random().toString(36).slice(2)}`,
          amount: a.amount,
          status: "succeeded",
          client_secret: "secret",
        };
        stripeState.intents.set(pi.id, pi);
        return pi;
      },
      retrieve: async (id: string) => stripeState.intents.get(id),
      cancel: vi.fn(),
    };
    customers = { create: async () => ({ id: "cus_922" }) };
    refunds = {
      create: async (a: { payment_intent: string; amount: number }) => {
        stripeState.refunds.push({
          intent: a.payment_intent,
          amount: a.amount / 100,
        });
        return {
          id: `re_922_${Math.random().toString(36).slice(2)}`,
          status: "succeeded",
        };
      },
      list: async () => ({ data: [] }),
    };
    transfers = { createReversal: vi.fn() };
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const EventEditSvc = (
  await import("../src/modules/event-transaction/event-edit.service")
).default;
const EventCheckoutSvc = (
  await import("../src/modules/payment/event-checkout.service")
).default;
const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;
const { eventBreakdownSnapshot } =
  await import("../src/modules/payment/event-breakdown-snapshot");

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

describe("a replaced Supplier on an Event paid by event checkout (api#922)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const users: string[] = [];
  const assets: string[] = [];
  const policies: string[] = [];
  let host = "";
  let citizen = "";
  let supplier = "";
  let n = 0;

  const person = async (tag: string, extra: object = {}) => {
    const u = await prisma.user.create({
      data: {
        email: `ev922_${tag}_${run}@example.com`,
        password: "pw",
        name: `Ev ${tag}`,
        ...extra,
      },
    });
    users.push(u.id);
    return u.id;
  };
  const policy = async (refundPercent: number) => {
    const p = await prisma.cancellationPolicy.create({
      data: {
        name: `Ev922 ${refundPercent} ${run}`,
        rules: { create: [{ hoursBeforeEvent: 0, refundPercent }] },
      },
    });
    policies.push(p.id);
    return p.id;
  };
  // Cheaper than anything else in the category, so it is offered.
  const gear = async (price: number, cancellationPolicyId: string) => {
    const a = await prisma.asset.create({
      data: {
        ownerId: supplier,
        category: "lighting",
        name: `Light ${run} ${++n}`,
        description: "x",
        quantity: 5,
        price: new Prisma.Decimal(price),
        billingRate: "daily",
        status: "available",
        cancellationPolicyId,
      },
    });
    assets.push(a.id);
    return a.id;
  };

  /** What a line charges: 10% commission, 5% fee, 3% processing. */
  const parts = (price: number) => ({
    price,
    commissionPct: 10,
    commission: price * 0.1,
    platformFeePct: 5,
    platformFee: price * 0.05,
    processingFee: price * 0.03,
    lineTotal: Number((price * 1.18).toFixed(2)),
  });

  /** An Event paid by one invoice: the line to replace, and one that stays. */
  const paidEvent = async (lineStatus: "approved" | "rejected") => {
    const startAt = new Date(Date.now() + 86_400_000 * (100 + ++n * 3));
    const endAt = new Date(startAt.getTime() + 4 * 3_600_000);
    const total = parts(2).lineTotal + parts(1000).lineTotal;
    const money = {
      totalAmount: total,
      hostMarkupAmount: 100.2,
      commissionPct: 10,
    };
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
        ...money,
      },
    });
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: citizen,
        guestCount: 10,
        totalAmount: total,
        status: "confirmed",
        startAt,
        endAt,
      },
    });
    const line = async (
      price: number,
      status: "approved" | "rejected",
      assetId: string,
    ) => {
      const p = parts(price);
      return prisma.eventAssetTransaction.create({
        data: {
          eventId: event.id,
          bookingId: booking.id,
          assetId,
          providerId: supplier,
          agreedPrice: price,
          commissionAmount: p.commission,
          platformFeeAmount: p.platformFee,
          platformFeePct: 5,
          processingFeeAmount: p.processingFee,
          periods: 1,
          status,
          quantity: 1,
        },
      });
    };
    const old = await line(2, lineStatus, await gear(2, policies[0]));
    const kept = await line(1000, "approved", await gear(1000, policies[0]));
    const intent = `pi_922_main_${run}_${n}`;
    const lines = [
      { sourceId: old.id, ...parts(2) },
      { sourceId: kept.id, ...parts(1000) },
    ];
    const sum = (
      key: "price" | "commission" | "platformFee" | "processingFee",
    ) => lines.reduce((s, l) => s + l[key], 0);
    await prisma.invoice.create({
      data: {
        payerId: citizen,
        subtotalAmount: total,
        discountedSubtotal: total,
        grossAmount: total,
        currency: "PHP",
        status: "paid",
        platformFeeSnapshot: eventBreakdownSnapshot({
          itemsTotal: sum("price"),
          commissionTotal: sum("commission"),
          platformFee: sum("platformFee"),
          processingFee: sum("processingFee"),
          total,
          lines,
        }),
        items: {
          create: lines.map((l) => ({
            amount: l.lineTotal,
            description: "line",
            sourceType: "event_asset_transaction" as const,
            sourceId: l.sourceId,
          })),
        },
        payments: {
          create: {
            amount: total,
            method: "stripe",
            status: "paid",
            providerReference: intent,
            paidAt: new Date(Date.now() - 60_000),
          },
        },
      },
    });
    return { event, booking, old, kept, intent, total };
  };

  /** The host proposes `price`, the citizen accepts (and pays if it's more). */
  const swap = async (
    e: Awaited<ReturnType<typeof paidEvent>>,
    from: string,
    price: number,
    policyId = policies[0],
  ) => {
    const itemId = await gear(price, policyId);
    const row = (await internals.line("asset", from, host)) as {
      charge: Prisma.Decimal;
    };
    const candidate = (await internals.listingsLike("asset", row, host)).find(
      (c) => c.itemId === itemId,
    );
    expect(candidate, "the replacement is offered").toBeDefined();
    const { charge } = await internals.priceReplacement(
      "asset",
      row,
      candidate,
    );
    const p = await prisma.eventEditProposal.create({
      data: {
        eventId: e.event.id,
        bookingId: e.booking.id,
        proposedById: host,
        type: "swap",
        kind: "asset",
        replacesTransactionId: from,
        itemId,
        currentPrice: row.charge,
        proposedPrice: charge,
        priceDelta: charge.sub(row.charge),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const answer = await EventEditSvc.accept(citizen, p.id);
    if ("paymentRequired" in answer && answer.paymentRequired) {
      await EventEditSvc.confirmPayment(citizen, p.id);
    }
    const after = await prisma.eventEditProposal.findUniqueOrThrow({
      where: { id: p.id },
    });
    expect(after.status).toBe("accepted");
    return {
      to: after.appliedTransactionId!,
      delta: p.priceDelta.toNumber(),
      intent: after.deltaPaymentIntentId,
    };
  };

  const sent = (intent: string | null) =>
    Number(
      stripeState.refunds
        .filter((r) => r.intent === intent)
        .reduce((s, r) => s + r.amount, 0)
        .toFixed(2),
    );
  const all = () =>
    Number(stripeState.refunds.reduce((s, r) => s + r.amount, 0).toFixed(2));

  const commission = async (bookingId: string) => {
    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: {
        event: true,
        assetTransactions: true,
        serviceTransactions: true,
        venueTransactions: true,
      },
    });
    const lines = await (
      PayoutSvc as unknown as {
        chargedLinesForBooking(b: unknown): Promise<never>;
      }
    ).chargedLinesForBooking(booking);
    return PayoutSvc.eventFoxerCommission(booking, lines).toNumber();
  };

  beforeAll(async () => {
    host = await person("host", {
      roleType: ["eventFoxer"],
      commissionPct: 10,
    });
    citizen = await person("citizen");
    supplier = await person("supplier");
    await policy(100);
    await policy(50);
  });
  beforeEach(() => {
    stripeState.refunds.length = 0;
  });
  afterAll(async () => {
    const events = await prisma.event.findMany({
      where: { clientId: citizen },
      select: { id: true },
    });
    const eventId = { in: events.map((e) => e.id) };
    const invoice = { payerId: citizen };
    await prisma.refund.deleteMany({
      where: {
        OR: [{ booking: { userId: citizen } }, { payment: { invoice } }],
      },
    });
    await prisma.payment.deleteMany({ where: { invoice } });
    await prisma.invoiceItem.deleteMany({ where: { invoice } });
    await prisma.invoice.deleteMany({ where: invoice });
    await prisma.eventEditProposal.deleteMany({ where: { eventId } });
    await prisma.eventAssetTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { userId: citizen } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.asset.deleteMany({ where: { id: { in: assets } } });
    await prisma.cancellationPolicy.deleteMany({
      where: { id: { in: policies } },
    });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  // `approved`: the line was let go by the swap. `rejected`: its Supplier had
  // declined, and it keeps that status, so it must not be refunded as well.
  describe.each(["approved", "rejected"] as const)(
    "replacing a line that was %s",
    (was) => {
      it.each([
        ["the same", 2],
        ["a higher", 3],
        ["a lower", 1],
      ])(
        "refunds everything the client paid, for %s price",
        async (_, price) => {
          const e = await paidEvent(was);
          const s = await swap(e, e.old.id, price);
          expect(Math.sign(s.delta)).toBe(Math.sign(price - 2));

          const { totalRefunded } = await EventCheckoutSvc.cancelEvent(
            e.event.id,
            citizen,
          );

          // With what a lower price already gave back, exactly what was paid.
          const paid = Number((e.total + Math.max(0, s.delta)).toFixed(2));
          expect(all()).toBe(paid);
          expect(totalRefunded).toBeCloseTo(e.total + s.delta, 2);
          // Each payment gives back what it took, never more.
          expect(sent(e.intent)).toBe(Number(e.total.toFixed(2)));
          if (s.delta > 0) {
            expect(sent(s.intent)).toBe(Number(s.delta.toFixed(2)));
          }
          const invoices = await prisma.invoice.findMany({
            where: {
              payments: {
                some: { providerReference: { in: [e.intent, s.intent ?? ""] } },
              },
            },
          });
          expect(invoices.map((i) => i.status)).toEqual(
            invoices.map(() => "refunded"),
          );
        },
      );
    },
  );

  it("follows a replacement that was replaced again", async () => {
    const e = await paidEvent("approved");
    const first = await swap(e, e.old.id, 3);
    const second = await swap(e, first.to, 5);

    await EventCheckoutSvc.cancelEvent(e.event.id, citizen);

    expect(all()).toBeCloseTo(e.total + first.delta + second.delta, 2);
    expect(sent(first.intent)).toBeCloseTo(first.delta, 2);
    expect(sent(second.intent)).toBeCloseTo(second.delta, 2);
    expect(sent(e.intent)).toBeCloseTo(e.total, 2);
  });

  it("applies the replacement's own policy to all that was paid for it", async () => {
    const e = await paidEvent("rejected");
    const s = await swap(e, e.old.id, 3, policies[1]);

    await EventCheckoutSvc.cancelEvent(e.event.id, citizen);

    const line = parts(2).lineTotal + s.delta;
    expect(all()).toBeCloseTo(parts(1000).lineTotal + line / 2, 1);
  });

  it.each([
    ["the same", 2],
    ["a higher", 3],
    ["a lower", 1],
  ])(
    "pays the Event Foxer's commission on the replacement, for %s price",
    async (_, price) => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, price);
      const line = await prisma.eventAssetTransaction.findUniqueOrThrow({
        where: { id: s.to },
      });

      expect(await commission(e.booking.id)).toBeCloseTo(
        100 + line.commissionAmount!.toNumber(),
        2,
      );
      expect(line.commissionAmount!.toNumber()).toBeGreaterThan(0);
    },
  );
});
