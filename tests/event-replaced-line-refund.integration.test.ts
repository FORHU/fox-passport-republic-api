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
  refunds: [] as {
    intent: string;
    amount: number;
    id?: string;
    status?: string;
    key?: string;
    metadata?: { refundId?: string };
  }[],
  /** What each payment took: Stripe refuses to give back more. */
  took: new Map<string, number>(),
  /** A payment whose refunds Stripe refuses for another reason. */
  refuses: null as string | null,
  /** Why: `balance_insufficient` passes by itself. */
  refusal: undefined as string | undefined,
  /** Stripe gives no answer to a refund. */
  silent: false,
  /** Stripe never answers once this many refunds were made. */
  hangsAfter: Infinity,
  /** Stripe makes the refund, but its answer is lost. */
  lost: false,
  /** Whether a refund goes through at once, or later. */
  settles: true,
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
      create: async (
        a: {
          payment_intent: string;
          amount: number;
          metadata?: { refundId?: string };
        },
        o?: { idempotencyKey?: string },
      ) => {
        const same = stripeState.refunds.find(
          (r) => r.key && r.key === o?.idempotencyKey,
        );
        // Stripe repeats its first answer, whatever happened since.
        if (same) return { ...same, status: "succeeded" };
        if (stripeState.silent) throw new Error("no answer");
        if (stripeState.refunds.length >= stripeState.hangsAfter)
          return new Promise<never>(() => {});
        if (stripeState.refuses === a.payment_intent)
          throw Object.assign(new Error("refused"), {
            statusCode: 400,
            code: stripeState.refusal,
          });
        const back = stripeState.refunds
          .filter((r) => r.intent === a.payment_intent)
          .reduce((sum, r) => sum + r.amount * 100, a.amount);
        const took =
          stripeState.took.get(a.payment_intent) ??
          stripeState.intents.get(a.payment_intent)?.amount ??
          0;
        if (Math.round(back) > took) throw new Error("greater than charge");
        const made = {
          intent: a.payment_intent,
          amount: a.amount / 100,
          id: `re_922_${Math.random().toString(36).slice(2)}`,
          status: stripeState.settles ? "succeeded" : "pending",
          key: o?.idempotencyKey,
          metadata: a.metadata,
        };
        stripeState.refunds.push(made);
        if (stripeState.lost) throw new Error("socket hang up");
        return made;
      },
      retrieve: async (id: string) =>
        stripeState.refunds.find((r) => r.id === id),
      list: async (a: { payment_intent: string }) => ({
        data: stripeState.refunds
          .filter((r) => r.intent === a.payment_intent)
          .map((r) => ({ ...r, amount: Math.round(r.amount * 100) })),
      }),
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
const AdminSvc = (await import("../src/modules/admin/admin.service")).default;
const Deductions = (
  await import("../src/modules/payout/payout-deduction.repository")
).default;
const Payments = (await import("../src/modules/payment/payment.repository"))
  .default;
const RefundSvc = (await import("../src/modules/refund/refund.service"))
  .default;
const { sendDueRefunds, sendRefunds } =
  await import("../src/modules/refund/refund-outbox");
const IdempotencySvc = (
  await import("../src/modules/idempotency/idempotency.service")
).default;
const { eventBreakdownSnapshot } =
  await import("../src/modules/payment/event-breakdown-snapshot");

type Internals = {
  line(k: string, id: string, host: string): Promise<unknown>;
  listingsLike(
    k: string,
    row: unknown,
    host: string,
    take: number,
    itemId: string,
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
  let admin = "";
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
        category: "led_screens",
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
    stripeState.took.set(intent, Math.round(total * 100));
    return { event, booking, old, kept, intent, total };
  };

  /** The host proposes a replacement at `price`. */
  const propose = async (
    e: Awaited<ReturnType<typeof paidEvent>>,
    from: string,
    price: number,
    policyId = policies[0],
  ) => {
    const itemId = await gear(price, policyId);
    const row = (await internals.line("asset", from, host)) as {
      charge: Prisma.Decimal;
    };
    const candidate = (
      await internals.listingsLike("asset", row, host, 20, itemId)
    ).find((c) => c.itemId === itemId);
    expect(candidate, "the replacement is offered").toBeDefined();
    const { charge } = await internals.priceReplacement(
      "asset",
      row,
      candidate,
    );
    return prisma.eventEditProposal.create({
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
  };

  /** The host proposes `price`, the citizen accepts (and pays if it's more). */
  const swap = async (
    e: Awaited<ReturnType<typeof paidEvent>>,
    from: string,
    price: number,
    policyId = policies[0],
  ) => {
    const p = await propose(e, from, price, policyId);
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
    admin = await person("admin", { systemRole: "admin" });
    await policy(100);
    await policy(50);
  });
  beforeEach(() => {
    stripeState.refunds.length = 0;
    stripeState.refuses = null;
    stripeState.refusal = undefined;
    stripeState.silent = false;
    stripeState.hangsAfter = Infinity;
    stripeState.lost = false;
    stripeState.settles = true;
  });
  afterAll(async () => {
    const paidOut = { providerId: { in: users } };
    await prisma.payoutDeduction.deleteMany({ where: paidOut });
    await prisma.payout.deleteMany({ where: paidOut });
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
    await prisma.voucherRedemption.deleteMany({
      where: { userId: citizen },
    });
    await prisma.voucher.deleteMany({
      where: { promotion: { providerId: host } },
    });
    await prisma.promotion.deleteMany({ where: { providerId: host } });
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
    await prisma.requestIdempotencyKey.deleteMany({
      where: { requesterId: { in: users } },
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

  const paidInvoice = (intent: string) => ({
    payments: { some: { providerReference: intent } },
  });

  it("gives back every cheaper swap, on one line and on two", async () => {
    const e = await paidEvent("approved");
    const first = await swap(e, e.old.id, 1.5);
    const second = await swap(e, first.to, 1);
    const other = await swap(e, e.kept.id, 0.5);
    expect(all()).toBeCloseTo(-(first.delta + second.delta + other.delta), 2);

    await EventCheckoutSvc.cancelEvent(e.event.id, citizen);

    expect(all()).toBeCloseTo(e.total, 2);
  });

  it("gives back all that was paid after one line went up and another down", async () => {
    const e = await paidEvent("approved");
    const up = await swap(e, e.old.id, 5);
    await swap(e, e.kept.id, 1);

    await EventCheckoutSvc.cancelEvent(e.event.id, citizen);

    expect(all()).toBeCloseTo(e.total + up.delta, 2);
  });

  // The checkout page was opened before the swap and paid after it.
  it.each([
    ["a higher", 3],
    ["a lower", 1],
  ])(
    "counts only money that moved when %s price was agreed before paying",
    async (_, price) => {
      const e = await paidEvent("rejected");
      const status = (s: "pending" | "confirmed") =>
        prisma.booking.update({
          where: { id: e.booking.id },
          data: { status: s },
        });
      await status("pending");
      const s = await swap(e, e.old.id, price);
      await status("confirmed");
      expect(s.intent).toBeNull();
      let paid = e.total;
      if (s.delta > 0) {
        const intent = `pi_922_rest_${run}_${++n}`;
        stripeState.took.set(intent, Math.round(s.delta * 100));
        await Payments.createPayment({
          bookingId: e.booking.id,
          amount: s.delta,
          currency: "PHP",
          method: "stripe",
          paymentType: "full",
          paymentStatus: "paid",
          transactionId: intent,
          paidAt: new Date(),
        });
        paid += s.delta;
      }

      await EventCheckoutSvc.cancelEvent(e.event.id, citizen);

      expect(all()).toBeCloseTo(paid, 2);
    },
  );

  it("still refunds the declined line when its replacement was cancelled", async () => {
    const e = await paidEvent("rejected");
    const s = await swap(e, e.old.id, 2);
    await prisma.eventAssetTransaction.update({
      where: { id: s.to },
      data: { status: "cancelled" },
    });

    await EventCheckoutSvc.cancelEvent(e.event.id, citizen);

    expect(all()).toBeCloseTo(e.total, 2);
  });

  it("refunds a replaced line of an older invoice with no breakdown", async () => {
    const e = await paidEvent("rejected");
    await prisma.invoice.updateMany({
      where: paidInvoice(e.intent),
      data: { platformFeeSnapshot: Prisma.DbNull },
    });
    const s = await swap(e, e.old.id, 3);

    await EventCheckoutSvc.cancelEvent(e.event.id, citizen);

    expect(all()).toBeCloseTo(e.total + s.delta, 2);
  });

  it("refunds the rest of a booking paid in one payment after a cheaper swap", async () => {
    const e = await paidEvent("approved");
    // Billed by the booking itself, as POST /payments/create-intent does.
    const { id } = await prisma.invoice.findFirstOrThrow({
      where: paidInvoice(e.intent),
    });
    await prisma.invoiceItem.deleteMany({ where: { invoiceId: id } });
    await prisma.invoiceItem.create({
      data: {
        invoiceId: id,
        amount: e.total,
        description: "booking",
        sourceType: "booking",
        sourceId: e.booking.id,
      },
    });
    await swap(e, e.old.id, 1);

    await EventCheckoutSvc.cancelEvent(e.event.id, citizen);

    expect(all()).toBeCloseTo(e.total, 2);
  });

  it("makes no swap once the event is being cancelled", async () => {
    const e = await paidEvent("approved");
    const [cancelled, swapped] = await Promise.allSettled([
      EventCheckoutSvc.cancelEvent(e.event.id, citizen),
      swap(e, e.old.id, 1),
    ]);
    // Either the swap came first and the client tries again, or it was refused.
    if (cancelled.status === "rejected") {
      expect(swapped.status).toBe("fulfilled");
      await EventCheckoutSvc.cancelEvent(e.event.id, citizen);
    }
    expect(all()).toBeCloseTo(e.total, 2);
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

  describe("an admin's refund of one item (api#924)", () => {
    const refund = (transactionId: string, amount: number) =>
      AdminSvc.createItemizedRefund({
        kind: "asset",
        transactionId,
        amount,
        reason: "test",
        adminId: admin,
        idempotencyKey: `ev922-${run}-${++n}`,
      }) as Promise<{ status: string; amount: Prisma.Decimal; id: string }>;
    const round = (x: number) => Number(x.toFixed(2));
    /** What refunds took off the payout of a source, made yet or not. */
    const takenBack = async (sourceId: string) => {
      const rows = await prisma.payoutDeduction.findMany({
        where: { sourceId },
      });
      return round(rows.reduce((sum, r) => sum + Number(r.amount), 0));
    };
    /** The sweep's next round, whatever was put off. */
    const sweep = async (bookingId: string) => {
      await prisma.refund.updateMany({
        where: { bookingId, status: "pending" },
        data: { nextAttemptAt: new Date(0) },
      });
      const due = await prisma.refund.findMany({
        where: { bookingId, status: "pending" },
      });
      await sendRefunds(due);
    };

    it.each([
      ["the same", 2],
      ["a higher", 3],
      ["a lower", 1],
    ])(
      "gives back up to all that was paid for a replacement, for %s price",
      async (_, price) => {
        const e = await paidEvent("rejected");
        const s = await swap(e, e.old.id, price);
        stripeState.refunds.length = 0;
        const paid = round(parts(2).lineTotal + s.delta);

        await expect(refund(s.to, round(paid + 0.01))).rejects.toThrow(
          `remaining: ${paid}`,
        );
        const done = await refund(s.to, paid);

        expect(done.status).toBe("succeeded");
        expect(Number(done.amount)).toBe(paid);
        expect(all()).toBe(paid);
        await expect(refund(s.to, 0.01)).rejects.toThrow(/remaining: 0/);
        // Cancelling afterwards gives back the rest, and no more.
        await EventCheckoutSvc.cancelEvent(e.event.id, citizen);
        expect(all()).toBeCloseTo(e.total + s.delta, 2);
      },
    );

    it("takes back the new Supplier's share and the Event Foxer's", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 3);
      const line = await prisma.eventAssetTransaction.findUniqueOrThrow({
        where: { id: s.to },
      });

      await refund(s.to, round(parts(2).lineTotal + s.delta));

      expect(await takenBack(s.to)).toBe(line.agreedPrice.toNumber());
      expect(await takenBack(e.booking.id)).toBe(
        line.commissionAmount!.toNumber(),
      );
    });

    describe("payouts after a refund (api#928, api#929)", () => {
      const payouts = async (e: Awaited<ReturnType<typeof paidEvent>>) => {
        const rows = await prisma.payout.findMany({
          where: { sourceId: { in: [e.booking.id, e.old.id, e.kept.id] } },
        });
        return (id: string) => {
          const p = rows.find((r) => r.sourceId === id);
          return p && { amount: Number(p.payoutAmount), why: p.failureReason };
        };
      };
      const half = round(parts(1000).lineTotal / 2);
      const whole = { kept: 1000, old: 2, host: 100.2 };

      it.each(["before", "after"])(
        "lowers only the refunded item's share when refunded %s the payouts are made",
        async (when) => {
          const e = await paidEvent("approved");
          const pay = () =>
            PayoutSvc.createPayoutsForEventBooking(e.booking.id);
          if (when === "after") await pay();
          await refund(e.kept.id, half);
          await pay();

          const of = await payouts(e);
          // Not onboarded here, so each waits: none is cancelled.
          expect(of(e.kept.id)).toEqual({
            amount: whole.kept - 500,
            why: "not_onboarded",
          });
          expect(of(e.old.id)).toEqual({
            amount: whole.old,
            why: "not_onboarded",
          });
          expect(of(e.booking.id)?.amount).toBeCloseTo(
            whole.host - parts(1000).commission / 2,
            2,
          );
          expect(of(e.booking.id)?.why).toBe("not_onboarded");
        },
      );

      it("adds up several refunds and never pays an item given back in full", async () => {
        const e = await paidEvent("approved");
        await refund(e.kept.id, half);
        await PayoutSvc.createPayoutsForEventBooking(e.booking.id);
        await refund(e.kept.id, round(parts(1000).lineTotal - half));

        const of = await payouts(e);
        expect(of(e.kept.id)?.why).toBe("source_refunded");
        // The other item's commission is still the Event Foxer's.
        expect(of(e.booking.id)?.amount).toBeCloseTo(parts(2).commission, 2);
      });

      it("takes no commission for a refunded line that was never delivered", async () => {
        const e = await paidEvent("rejected");
        await refund(e.old.id, parts(2).lineTotal);
        await PayoutSvc.createPayoutsForEventBooking(e.booking.id);

        const of = await payouts(e);
        expect(of(e.old.id)).toBeUndefined();
        expect(of(e.booking.id)?.amount).toBeCloseTo(parts(1000).commission, 2);
      });

      it("takes a line's commission when its replacement was delivered", async () => {
        const e = await paidEvent("approved");
        const half = round(parts(2).lineTotal / 2);
        await refund(e.old.id, half);
        await swap(e, e.old.id, 2);
        await PayoutSvc.createPayoutsForEventBooking(e.booking.id);

        expect((await payouts(e))(e.booking.id)?.amount).toBeCloseTo(
          parts(1000).commission + parts(2).commission / 2,
          2,
        );
      });

      it("takes it off once when the refund lands as the payouts are made", async () => {
        const e = await paidEvent("approved");
        await Promise.all([
          refund(e.kept.id, half),
          PayoutSvc.createPayoutsForEventBooking(e.booking.id),
        ]);
        expect((await payouts(e))(e.kept.id)?.amount).toBe(500);
      });
    });

    it("refuses the item that was replaced and names the one in its place", async () => {
      const e = await paidEvent("rejected");
      const first = await swap(e, e.old.id, 2);
      const second = await swap(e, first.to, 2);

      await expect(refund(e.old.id, 1)).rejects.toThrow(second.to);
      await expect(refund(first.to, 1)).rejects.toThrow(second.to);
      expect(stripeState.refunds).toHaveLength(0);
    });

    it("still refunds another item once the payment was partly refunded", async () => {
      const e = await paidEvent("approved");
      await swap(e, e.old.id, 1);

      await refund(e.kept.id, parts(1000).lineTotal);

      expect(sent(e.intent)).toBeGreaterThan(parts(1000).lineTotal);
    });

    it("reports the part Stripe refused and takes back only what went out", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 3);
      stripeState.refuses = e.intent;

      const done = await refund(s.to, round(parts(2).lineTotal + s.delta));

      const foxer = await takenBack(s.to);
      expect(done.status).toBe("failed");
      expect(Number(done.amount)).toBe(parts(2).lineTotal);
      expect(all()).toBe(round(s.delta));
      expect(foxer).toBeGreaterThan(0);
      expect(foxer).toBeLessThan(3);
      // Still owed, so it is sent again and not refunded anew (api#927).
      await expect(refund(s.to, 0.01)).rejects.toThrow(
        `${parts(2).lineTotal.toFixed(2)} of this item failed before`,
      );
    });

    // The difference's payment is empty by then, so it is no longer listed.
    it("doesn't refund it twice when the event is cancelled afterwards", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 3);
      // The other line keeps half, so the payment could cover a second refund.
      const other = await swap(e, e.kept.id, 1000, policies[1]);
      await refund(s.to, round(s.delta));
      const difference = await prisma.payment.findUniqueOrThrow({
        where: { providerReference: s.intent! },
      });
      expect(difference.status).toBe("refunded");

      await EventCheckoutSvc.cancelEvent(e.event.id, citizen);

      expect(other.delta).toBe(0);
      expect(all()).toBeCloseTo(
        parts(2).lineTotal + s.delta + parts(1000).lineTotal / 2,
        1,
      );
    });

    it("still refuses the replaced item once the event is cancelled", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 1, policies[1]);
      await EventCheckoutSvc.cancelEvent(e.event.id, citizen);
      const before = all();

      await expect(refund(e.old.id, 0.5)).rejects.toThrow(s.to);
      // Its replacement gives back what the policy kept, and no more.
      const left = round((parts(2).lineTotal + s.delta) / 2);
      await expect(refund(s.to, left + 0.02)).rejects.toThrow(/remaining/);
      expect(all()).toBe(before);
    });

    it("reports a refused part also when the other is still on its way", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 3);
      stripeState.refuses = s.intent;
      stripeState.settles = false;

      const done = await refund(s.to, round(parts(2).lineTotal + s.delta));

      expect(done.status).toBe("failed");
      expect(Number(done.amount)).toBe(round(s.delta));
    });

    it("keeps the difference refundable while the rest failed", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 3);
      await refund(e.kept.id, parts(1000).lineTotal);
      stripeState.refuses = s.intent;
      const half = await refund(
        s.to,
        round(parts(2).lineTotal + s.delta - 0.5),
      );
      stripeState.refuses = null;
      expect(half.status).toBe("failed");
      const main = await prisma.payment.findUniqueOrThrow({
        where: { providerReference: e.intent },
      });
      expect(main.status).toBe("partially_refunded");

      await expect(refund(s.to, 0.5)).rejects.toThrow(/still owed/);
      await RefundSvc.retryRefund(half.id, admin);
      await refund(s.to, 0.5);

      expect(all()).toBeCloseTo(e.total + s.delta, 2);
      expect(sent(s.intent)).toBe(round(s.delta));
    });

    it("counts the rest of a balance after a refund emptied its payment", async () => {
      const e = await paidEvent("rejected");
      const status = (s: "pending" | "confirmed") =>
        prisma.booking.update({
          where: { id: e.booking.id },
          data: { status: s },
        });
      await status("pending");
      const s = await swap(e, e.old.id, 3);
      await status("confirmed");
      const intent = `pi_922_rest_${run}_${++n}`;
      stripeState.took.set(intent, Math.round(s.delta * 100));
      await Payments.createPayment({
        bookingId: e.booking.id,
        amount: s.delta,
        currency: "PHP",
        method: "stripe",
        paymentType: "full",
        paymentStatus: "paid",
        transactionId: intent,
        paidAt: new Date(),
      });

      await refund(s.to, round(s.delta));
      expect(sent(intent)).toBe(round(s.delta));
      await refund(s.to, parts(2).lineTotal);

      expect(all()).toBe(round(parts(2).lineTotal + s.delta));
      await expect(refund(s.to, 0.01)).rejects.toThrow(/remaining: 0/);
    });

    it("keeps a refund Stripe didn't answer pending, and counts it", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 2);
      stripeState.silent = true;

      const done = await refund(s.to, parts(2).lineTotal);

      expect(done.status).toBe("pending");
      stripeState.silent = false;
      await expect(refund(s.to, 0.01)).rejects.toThrow(/remaining: 0/);
    });

    it("remembers a cheaper swap's refund that Stripe first refused", async () => {
      const e = await paidEvent("rejected");
      stripeState.refuses = e.intent;
      stripeState.refusal = "balance_insufficient";
      const s = await swap(e, e.old.id, 1);
      expect(all()).toBe(0);
      stripeState.refuses = null;
      await sweep(e.booking.id);
      expect(all()).toBe(round(-s.delta));
      const paid = round(parts(2).lineTotal + s.delta);

      await expect(refund(s.to, round(paid + 0.01))).rejects.toThrow(
        `remaining: ${paid}`,
      );
    });

    it("takes nothing back until the refund goes through, then once", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 2);
      const line = await prisma.eventAssetTransaction.findUniqueOrThrow({
        where: { id: s.to },
      });
      stripeState.silent = true;
      const done = await refund(s.to, parts(2).lineTotal);
      expect(await takenBack(s.to)).toBe(0);

      // Refused for good, then sent again by an admin.
      stripeState.silent = false;
      stripeState.refuses = e.intent;
      await sweep(e.booking.id);
      expect(await takenBack(s.to)).toBe(0);
      stripeState.refuses = null;
      const again = await RefundSvc.retryRefund(done.id, admin);
      expect(again.status).toBe("succeeded");
      // Stripe's own message about it comes later.
      await RefundSvc.handleWebhookRefundSucceeded({
        data: { object: { id: again.providerReference } },
      } as never);

      expect(await takenBack(s.to)).toBe(line.agreedPrice.toNumber());
      expect(await takenBack(e.booking.id)).toBe(
        line.commissionAmount!.toNumber(),
      );
    });

    it("takes back later what a database error skipped", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 2);
      const line = await prisma.eventAssetTransaction.findUniqueOrThrow({
        where: { id: s.to },
      });
      const mark = vi
        .spyOn(Payments, "markRefundStatusFromRefunds")
        .mockRejectedValueOnce(new Error("connection lost"));
      const done = await refund(s.to, parts(2).lineTotal);
      mark.mockRestore();
      expect(done.status).toBe("succeeded");
      expect(await takenBack(s.to)).toBe(0);

      await sendDueRefunds();
      await sendDueRefunds();

      expect(await takenBack(s.to)).toBe(line.agreedPrice.toNumber());
    });

    it("takes nothing back for a failed refund an admin rejected", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 3);
      stripeState.refuses = e.intent;
      const done = await refund(s.to, round(parts(2).lineTotal + s.delta));
      expect(done.status).toBe("failed");

      const before = await takenBack(s.to);
      await AdminSvc.resolveDispute(
        done.id,
        "reject",
        { userId: admin, email: "a@example.com" } as never,
        "Not owed after all",
      );
      await sendDueRefunds();

      expect(await takenBack(s.to)).toBe(before);
    });

    it("doesn't refund again when the request's result couldn't be saved", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 2);
      const request = {
        kind: "asset" as const,
        transactionId: s.to,
        amount: 0.5,
        reason: "test",
        adminId: admin,
        idempotencyKey: `ev922-${run}-same`,
      };
      const complete = vi
        .spyOn(IdempotencySvc, "complete")
        .mockRejectedValueOnce(new Error("connection lost"));
      await AdminSvc.createItemizedRefund(request);
      complete.mockRestore();

      await expect(AdminSvc.createItemizedRefund(request)).rejects.toThrow(
        /already in progress/,
      );
      expect(all()).toBe(0.5);
    });

    it("lets the event be cancelled once the invoice's payment is empty", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 3);
      await refund(e.kept.id, parts(1000).lineTotal);
      stripeState.refuses = s.intent;
      const failed = await refund(s.to, round(parts(2).lineTotal + s.delta));
      stripeState.refuses = null;

      await EventCheckoutSvc.cancelEvent(e.event.id, citizen);
      // The part that failed waits to be sent again (api#927).
      expect(sent(s.intent)).toBe(0);
      await RefundSvc.retryRefund(failed.id, admin);

      expect(sent(s.intent)).toBe(round(s.delta));
      expect(all()).toBeCloseTo(e.total + s.delta, 2);
    });

    it("lets one of two admins refund the same replacement", async () => {
      const e = await paidEvent("rejected");
      const s = await swap(e, e.old.id, 3);
      const paid = round(parts(2).lineTotal + s.delta);

      const done = await Promise.allSettled([
        refund(s.to, paid),
        refund(s.to, paid),
      ]);

      expect(done.map((d) => d.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(all()).toBe(paid);
    });

    describe("a refund and a cancellation at the same moment (api#930)", () => {
      const line = parts(1000).lineTotal;
      const cancel = (e: Awaited<ReturnType<typeof paidEvent>>) =>
        EventCheckoutSvc.cancelEvent(e.event.id, citizen);

      it.each([1, 2, 3, 4, 5, 6])(
        "never gives an item back twice, whoever is first (%i)",
        async (round_) => {
          const e = await paidEvent("approved");
          const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
          // The cancellation reads for a while before it takes its locks.
          const [admins] = await Promise.allSettled([
            wait(round_ * 6).then(() => refund(e.kept.id, line)),
            cancel(e),
          ]);

          expect(all()).toBeCloseTo(e.total, 2);
          const refunds = await prisma.refund.findMany({
            where: { payment: { providerReference: e.intent } },
          });
          const given = refunds.reduce((sum, r) => sum + Number(r.amount), 0);
          expect(given).toBeCloseTo(e.total, 2);
          expect(await takenBack(e.kept.id)).toBe(1000);
          if (admins.status === "rejected") {
            expect(String(admins.reason)).toMatch(
              /remaining: 0|nothing to refund/,
            );
          }
        },
      );

      it("counts an admin's refund that lands while the cancellation is being worked out", async () => {
        const e = await paidEvent("approved");
        const real = prisma.$transaction.bind(prisma);
        // After it has read the Event, before it takes any lock.
        const claim = vi
          .spyOn(prisma, "$transaction")
          .mockImplementationOnce((async (...args: never[]) => {
            await refund(e.kept.id, 500);
            return (real as (...a: never[]) => unknown)(...args);
          }) as never);
        await cancel(e);
        claim.mockRestore();

        expect(all()).toBeCloseTo(e.total, 2);
      });

      it.each([
        [
          "its booking was cancelled on its own",
          (e: Awaited<ReturnType<typeof paidEvent>>) =>
            prisma.booking.update({
              where: { id: e.booking.id },
              data: { status: "cancelled" },
            }),
        ],
        [
          "it was moved to another date",
          (e: Awaited<ReturnType<typeof paidEvent>>) =>
            prisma.event.update({
              where: { id: e.event.id },
              data: {
                startAt: new Date(e.event.startAt.getTime() - 3_600_000),
              },
            }),
        ],
      ])("refunds nothing when %s meanwhile", async (_, change) => {
        const e = await paidEvent("approved");
        const real = prisma.$transaction.bind(prisma);
        const claim = vi
          .spyOn(prisma, "$transaction")
          .mockImplementationOnce((async (...args: never[]) => {
            await change(e);
            return (real as (...a: never[]) => unknown)(...args);
          }) as never);
        await expect(cancel(e)).rejects.toMatchObject({ status: 409 });
        claim.mockRestore();
        expect(all()).toBe(0);
      });

      it("counts a refund an admin made by hand at that moment", async () => {
        const e = await paidEvent("approved");
        const real = prisma.$transaction.bind(prisma);
        const claim = vi
          .spyOn(prisma, "$transaction")
          .mockImplementationOnce((async (...args: never[]) => {
            await AdminSvc.createManualRefund({
              bookingId: e.booking.id,
              amount: 300,
              reason: "paid in cash",
              adminId: admin,
            });
            return (real as (...a: never[]) => unknown)(...args);
          }) as never);
        await cancel(e);
        claim.mockRestore();

        expect(all()).toBeCloseTo(e.total - 300, 2);
      });

      it("loses no refund or deduction when it stops before Stripe is called", async () => {
        const e = await paidEvent("approved");
        stripeState.silent = true;
        const stop = vi
          .spyOn(PayoutSvc, "settleDeductions")
          .mockRejectedValue(new Error("stopped"));
        await cancel(e);
        stop.mockRestore();
        stripeState.silent = false;
        expect(all()).toBe(0);

        await prisma.refund.updateMany({
          where: { payment: { providerReference: e.intent } },
          data: { nextAttemptAt: new Date(0) },
        });
        await sendDueRefunds();
        await sendDueRefunds();

        expect(all()).toBeCloseTo(e.total, 2);
        expect(await takenBack(e.kept.id)).toBe(1000);
        expect(await takenBack(e.old.id)).toBe(2);
      });

      it("changes nothing when working out the refunds fails", async () => {
        const e = await paidEvent("approved");
        const record = vi
          .spyOn(Deductions, "record")
          .mockRejectedValueOnce(new Error("connection lost"));
        await expect(cancel(e)).rejects.toThrow("connection lost");
        record.mockRestore();
        expect(
          await prisma.refund.count({
            where: { payment: { providerReference: e.intent } },
          }),
        ).toBe(0);

        await cancel(e);
        expect(all()).toBeCloseTo(e.total, 2);
      });
    });

    describe("a refund while a cheaper replacement is applied (api#935)", () => {
      const line = parts(1000).lineTotal;
      const given = async (intent: string) =>
        (
          await prisma.refund.findMany({
            where: { payment: { providerReference: intent } },
          })
        ).reduce((sum, r) => sum + Number(r.amount), 0);
      /** Runs `first` after the change was worked out, before it is applied. */
      const beforeApplying = (first: () => Promise<unknown>) => {
        const svc = EventEditSvc as unknown as {
          apply(...a: unknown[]): Promise<unknown>;
        };
        const real = svc.apply.bind(svc);
        return vi.spyOn(svc, "apply").mockImplementationOnce(async (...a) => {
          await first();
          return real(...a);
        });
      };

      it.each(["before", "during", "after"] as const)(
        "never gives a line back past what was paid, refunded %s",
        async (when) => {
          const e = await paidEvent("approved");
          const p = await propose(e, e.kept.id, 1);
          if (when === "before") await refund(e.kept.id, line);
          const spy =
            when === "during"
              ? beforeApplying(() => refund(e.kept.id, line))
              : null;
          await EventEditSvc.accept(citizen, p.id);
          spy?.mockRestore();
          const { appliedTransactionId } =
            await prisma.eventEditProposal.findUniqueOrThrow({
              where: { id: p.id },
            });
          expect(appliedTransactionId).toBeTruthy();
          if (when === "after") {
            await expect(refund(appliedTransactionId!, line)).rejects.toThrow(
              `remaining: ${parts(1).lineTotal}`,
            );
            await refund(appliedTransactionId!, parts(1).lineTotal);
          }

          expect(await given(e.intent)).toBeCloseTo(line, 2);
          expect(all()).toBeCloseTo(line, 2);
          await EventCheckoutSvc.cancelEvent(e.event.id, citizen);
          expect(await given(e.intent)).toBeCloseTo(e.total, 2);
          expect(all()).toBeCloseTo(e.total, 2);
        },
      );

      it("counts a refund by hand of the whole payment made meanwhile", async () => {
        const e = await paidEvent("approved");
        const p = await propose(e, e.kept.id, 1);
        const spy = beforeApplying(() =>
          AdminSvc.createManualRefund({
            bookingId: e.booking.id,
            amount: e.total,
            reason: "paid in cash",
            adminId: admin,
          }),
        );
        await EventEditSvc.accept(citizen, p.id);
        spy.mockRestore();

        expect(await given(e.intent)).toBeCloseTo(e.total, 2);
        expect(all()).toBe(0);
      });

      it("waits for a refund that holds the payment, and counts it", async () => {
        const e = await paidEvent("approved");
        const p = await propose(e, e.kept.id, 1);
        const payment = await prisma.payment.findUniqueOrThrow({
          where: { providerReference: e.intent },
        });
        let answer: Promise<unknown> = Promise.resolve();
        await prisma.$transaction(async (tx) => {
          await Payments.lockPayments([payment.id], tx);
          answer = EventEditSvc.accept(citizen, p.id);
          await new Promise((r) => setTimeout(r, 800));
          await tx.refund.create({
            data: {
              paymentId: payment.id,
              amount: e.total,
              status: "pending",
              reason: "test",
            },
          });
        });
        await answer;

        expect(await given(e.intent)).toBeCloseTo(e.total, 2);
      });

      it.each([1, 2, 3, 4])(
        "never promises more than was paid, whoever is first (%i)",
        async (round_) => {
          const e = await paidEvent("approved");
          const p = await propose(e, e.kept.id, 1);
          await Promise.allSettled([
            new Promise((r) => setTimeout(r, round_ * 12)).then(() =>
              refund(e.kept.id, line),
            ),
            EventEditSvc.accept(citizen, p.id),
          ]);
          expect(await given(e.intent)).toBeLessThanOrEqual(line + 0.01);
          await EventCheckoutSvc.cancelEvent(e.event.id, citizen);
          expect(await given(e.intent)).toBeCloseTo(e.total, 2);
        },
      );
    });

    describe("a cancellation that stops halfway (api#936)", () => {
      const cancel = (e: Awaited<ReturnType<typeof paidEvent>>) =>
        EventCheckoutSvc.cancelEvent(e.event.id, citizen);
      const invoiceOf = (intent: string) =>
        prisma.invoice.findFirstOrThrow({ where: paidInvoice(intent) });
      const status = async (intent: string) => (await invoiceOf(intent)).status;
      const refundsOf = (intent: string) =>
        prisma.refund.findMany({
          where: { payment: { providerReference: intent } },
          orderBy: { amount: "desc" },
        });
      const useVoucher = async (intent: string) => {
        const promotion = await prisma.promotion.create({
          data: {
            providerId: host,
            name: `Ev936 ${run} ${++n}`,
            discountType: "fixed",
            discountValue: 1,
            vouchers: { create: { code: `EV936-${run}-${n}` } },
          },
          include: { vouchers: true },
        });
        const { id } = await invoiceOf(intent);
        await prisma.voucherRedemption.create({
          data: {
            voucherId: promotion.vouchers[0].id,
            userId: citizen,
            invoiceId: id,
            discountAmount: 1,
          },
        });
        return () =>
          prisma.voucherRedemption.count({ where: { invoiceId: id } });
      };
      const dueNow = (intent: string) =>
        prisma.refund.updateMany({
          where: { payment: { providerReference: intent }, status: "pending" },
          data: { nextAttemptAt: new Date(0) },
        });
      /** The process stops right after the cancellation has committed. */
      const stopAfterCommit = async (
        e: Awaited<ReturnType<typeof paidEvent>>,
      ) => {
        const real = prisma.$transaction.bind(prisma);
        const spy = vi
          .spyOn(prisma, "$transaction")
          .mockImplementationOnce((async (...args: never[]) => {
            await (real as (...a: never[]) => unknown)(...args);
            throw new Error("stopped");
          }) as never);
        await expect(cancel(e)).rejects.toThrow("stopped");
        spy.mockRestore();
      };

      it("is finished by the sweep after a stop before the refunds, once", async () => {
        const e = await paidEvent("approved");
        const s = await swap(e, e.old.id, 3);
        const used = await useVoucher(e.intent);
        await stopAfterCommit(e);
        // Freed with the cancellation itself, not only by the sweep.
        expect(await used()).toBe(0);

        await dueNow(e.intent);
        await dueNow(s.intent!);
        await sendDueRefunds();

        expect(await status(e.intent)).toBe("refunded");
        expect(await status(s.intent!)).toBe("refunded");
        const before = await invoiceOf(e.intent);
        await sendDueRefunds();
        expect((await invoiceOf(e.intent)).updatedAt).toEqual(before.updatedAt);
        expect(all()).toBeCloseTo(e.total + s.delta, 2);
        expect(await used()).toBe(0);
      });

      it("is finished by the sweep after a stop during the refunds", async () => {
        const e = await paidEvent("approved");
        const used = await useVoucher(e.intent);
        stripeState.hangsAfter = 1;
        void cancel(e);
        await vi.waitFor(
          async () => {
            const rows = await refundsOf(e.intent);
            expect(rows.filter((r) => r.attempts > 0)).toHaveLength(2);
          },
          { timeout: 5000 },
        );
        stripeState.hangsAfter = Infinity;
        await dueNow(e.intent);
        await sendDueRefunds();

        expect(all()).toBeCloseTo(e.total, 2);
        expect(await status(e.intent)).toBe("refunded");
        expect(await used()).toBe(0);
      });

      it("repairs one that stopped before this was saved together", async () => {
        const e = await paidEvent("approved");
        await cancel(e);
        const used = await useVoucher(e.intent);
        await prisma.invoice.updateMany({
          where: paidInvoice(e.intent),
          data: { status: "paid" },
        });
        await sendDueRefunds();
        await sendDueRefunds();

        expect(await status(e.intent)).toBe("refunded");
        expect(await used()).toBe(0);
      });

      it("keeps the voucher used when the cancellation fails", async () => {
        const e = await paidEvent("approved");
        const used = await useVoucher(e.intent);
        const record = vi
          .spyOn(Deductions, "record")
          .mockRejectedValueOnce(new Error("connection lost"));
        await expect(cancel(e)).rejects.toThrow("connection lost");
        record.mockRestore();
        expect(await used()).toBe(1);
        expect(await status(e.intent)).toBe("paid");
      });

      it("follows a refund that fails later, and one sent again", async () => {
        const e = await paidEvent("approved");
        await cancel(e);
        expect(await status(e.intent)).toBe("refunded");
        const [big, small] = await refundsOf(e.intent);
        const fails = async (r: { providerReference: string | null }) => {
          const made = stripeState.refunds.find(
            (x) => x.id === r.providerReference,
          )!;
          made.status = "failed";
          made.amount = 0;
          await RefundSvc.handleWebhookRefundFailed({
            data: { object: { id: r.providerReference } },
          } as never);
        };

        await fails(small);
        expect(await status(e.intent)).toBe("partially_refunded");
        await fails(big);
        expect(await status(e.intent)).toBe("paid");
        // The sweep agrees.
        await sendDueRefunds();
        expect(await status(e.intent)).toBe("paid");

        await RefundSvc.retryRefund(big.id, admin);
        expect(await status(e.intent)).toBe("partially_refunded");
        await RefundSvc.resolveManual(small.id, admin, "cash");
        expect(await status(e.intent)).toBe("refunded");
      });

      it("counts a refund that Stripe refuses as not given", async () => {
        const e = await paidEvent("approved");
        stripeState.refuses = e.intent;
        await cancel(e);
        expect(await status(e.intent)).toBe("paid");
      });

      it("counts one still on its way, and leaves an event that is on alone", async () => {
        const on = await paidEvent("approved");
        await refund(on.kept.id, 500);
        const used = await useVoucher(on.intent);
        const e = await paidEvent("approved");
        stripeState.settles = false;
        await cancel(e);
        expect(await status(e.intent)).toBe("refunded");

        await sendDueRefunds();
        expect(await status(on.intent)).toBe("paid");
        expect(await used()).toBe(1);
        // So it can still be cancelled with its refunds.
        await cancel(on);
        expect(await status(on.intent)).toBe("refunded");
      });
    });

    describe("a refund that failed is still owed, once (api#927)", () => {
      const line = parts(1000).lineTotal;
      /** An Event whose larger line's refund Stripe refused. */
      const refused = async () => {
        const e = await paidEvent("approved");
        stripeState.refuses = e.intent;
        await expect(refund(e.kept.id, line)).rejects.toThrow("refused");
        stripeState.refuses = null;
        const failed = await prisma.refund.findFirstOrThrow({
          where: { assetTransactionId: e.kept.id },
        });
        expect(failed.status).toBe("failed");
        return { e, failed };
      };

      it("refuses the same refund again, and sends the failed one once", async () => {
        const { e, failed } = await refused();

        await expect(refund(e.kept.id, line)).rejects.toThrow(
          /failed before and is still owed/,
        );
        const tries = await Promise.allSettled([
          RefundSvc.retryRefund(failed.id, admin),
          RefundSvc.retryRefund(failed.id, admin),
        ]);

        expect(tries.filter((t) => t.status === "fulfilled")).toHaveLength(1);
        expect(all()).toBe(line);
        await expect(RefundSvc.retryRefund(failed.id, admin)).rejects.toThrow(
          /Only failed refunds/,
        );
      });

      it("is not refunded by a cancellation as well", async () => {
        const { e, failed } = await refused();

        await EventCheckoutSvc.cancelEvent(e.event.id, citizen);
        expect(all()).toBeCloseTo(parts(2).lineTotal, 2);
        await RefundSvc.retryRefund(failed.id, admin);

        expect(all()).toBeCloseTo(e.total, 2);
      });

      it("is not sent when the same money went back before failed ones counted", async () => {
        const { e, failed } = await refused();
        // What the old code allowed: the line refunded anew.
        await prisma.refund.create({
          data: {
            paymentId: failed.paymentId,
            invoiceItemId: failed.invoiceItemId,
            assetTransactionId: e.kept.id,
            amount: 100,
            status: "succeeded",
          },
        });

        await expect(RefundSvc.retryRefund(failed.id, admin)).rejects.toThrow(
          /already went back another way/,
        );
        expect(all()).toBe(0);
        const after = await prisma.refund.findUniqueOrThrow({
          where: { id: failed.id },
        });
        expect(after.status).toBe("failed");
      });

      it("still counts a cheaper swap's refund that failed", async () => {
        const e = await paidEvent("rejected");
        stripeState.refuses = e.intent;
        const s = await swap(e, e.old.id, 1);
        stripeState.refuses = null;
        const owed = await prisma.refund.findFirstOrThrow({
          where: { bookingId: e.booking.id },
        });
        expect(owed.status).toBe("failed");
        const paid = round(parts(2).lineTotal + s.delta);

        await expect(refund(s.to, round(paid + 0.01))).rejects.toThrow(
          `remaining: ${paid}`,
        );
        await refund(s.to, paid);
        await RefundSvc.retryRefund(owed.id, admin);

        expect(all()).toBe(parts(2).lineTotal);
      });

      it("asks Stripe again after a cancellation it didn't answer", async () => {
        const e = await paidEvent("approved");
        stripeState.lost = true;
        const { totalRefunded, refunds } = await EventCheckoutSvc.cancelEvent(
          e.event.id,
          citizen,
        );
        stripeState.lost = false;
        expect(refunds.map((r) => r.status)).toEqual(["pending", "pending"]);
        expect(totalRefunded).toBeCloseTo(e.total, 2);

        await prisma.refund.updateMany({
          where: { id: { in: refunds.map((r) => r.id) } },
          data: { nextAttemptAt: new Date(0) },
        });
        await sendDueRefunds();

        expect(all()).toBeCloseTo(e.total, 2);
        const after = await prisma.refund.findMany({
          where: { id: { in: refunds.map((r) => r.id) } },
        });
        expect(after.map((r) => r.status)).toEqual(["succeeded", "succeeded"]);
      });

      it("finds at Stripe a failed refund that got through after all", async () => {
        const { failed } = await refused();
        stripeState.refunds.push({
          id: `re_922_known_${run}`,
          intent: failed.providerIntent!,
          amount: line,
          status: "succeeded",
          metadata: { refundId: failed.id },
        });

        const done = await RefundSvc.retryRefund(failed.id, admin);

        expect(done.providerReference).toBe(`re_922_known_${run}`);
        expect(all()).toBe(line);
      });

      it("ignores Stripe repeating the old failure while it is sent again", async () => {
        const { failed } = await refused();
        stripeState.silent = true;
        await expect(RefundSvc.retryRefund(failed.id, admin)).rejects.toThrow(
          /outcome is unknown/,
        );
        stripeState.silent = false;

        await RefundSvc.handleWebhookRefundFailed({
          data: {
            object: { id: "re_922_old", metadata: { refundId: failed.id } },
          },
        } as never);

        const after = await prisma.refund.findUniqueOrThrow({
          where: { id: failed.id },
        });
        expect(after).toMatchObject({
          status: "pending",
          providerReference: null,
        });
      });

      const reject = (id: string) =>
        AdminSvc.resolveDispute(
          id,
          "reject",
          { userId: admin, email: "a@example.com" } as never,
          "Not owed after all",
        );
      const row = (id: string) =>
        prisma.refund.findUniqueOrThrow({ where: { id } });

      it("refuses even a small new refund of the item until it is dealt with", async () => {
        const { e, failed } = await refused();
        await expect(refund(e.kept.id, 1)).rejects.toMatchObject({
          code: "REFUND_FAILED_BEFORE",
        });

        await reject(failed.id);
        await expect(refund(e.kept.id, 1)).rejects.toThrow(/remaining: 0/);
        expect(all()).toBe(0);
      });

      it.each(["by hand", "rejected"])(
        "ends at zero when the money already went back (%s)",
        async (how) => {
          const { e, failed } = await refused();
          await prisma.refund.create({
            data: {
              paymentId: failed.paymentId,
              invoiceItemId: failed.invoiceItemId,
              assetTransactionId: e.kept.id,
              amount: line,
              status: "succeeded",
            },
          });

          await (how === "by hand"
            ? RefundSvc.resolveManual(failed.id, admin, "went back in May")
            : reject(failed.id));

          expect(await row(failed.id)).toMatchObject({
            status: "succeeded",
            amount: new Prisma.Decimal(0),
            supplierClawback: null,
            commissionClawback: null,
          });
          // The other line is still given back in full.
          await EventCheckoutSvc.cancelEvent(e.event.id, citizen);
          expect(all()).toBeCloseTo(parts(2).lineTotal, 2);
        },
      );

      it("counts only what was still missing when part of it went back before", async () => {
        const { e, failed } = await refused();
        await prisma.refund.create({
          data: {
            paymentId: failed.paymentId,
            invoiceItemId: failed.invoiceItemId,
            assetTransactionId: e.kept.id,
            amount: 400,
            status: "succeeded",
          },
        });

        await RefundSvc.resolveManual(failed.id, admin, "gave the rest");

        const closed = await row(failed.id);
        expect(Number(closed.amount)).toBe(round(line - 400));
        expect(Number(closed.supplierClawback)).toBeCloseTo(
          (1000 * (line - 400)) / line,
          2,
        );
        await EventCheckoutSvc.cancelEvent(e.event.id, citizen);
        expect(all()).toBeCloseTo(parts(2).lineTotal, 2);
      });

      it("isn't reopened by a late failure once it is settled by hand", async () => {
        const { failed } = await refused();
        await prisma.refund.update({
          where: { id: failed.id },
          data: { providerReference: `re_922_gone_${run}` },
        });
        await RefundSvc.resolveManual(failed.id, admin, "paid in cash");

        await RefundSvc.handleWebhookRefundFailed({
          data: { object: { id: `re_922_gone_${run}` } },
        } as never);

        expect((await row(failed.id)).status).toBe("succeeded");
      });

      it("doesn't take Stripe's repeated first answer for a refund that failed since", async () => {
        const e = await paidEvent("approved");
        stripeState.lost = true;
        await refund(e.kept.id, line);
        stripeState.lost = false;
        const made = stripeState.refunds[stripeState.refunds.length - 1];
        made.status = "failed";
        const queued = await prisma.refund.findFirstOrThrow({
          where: { assetTransactionId: e.kept.id },
        });
        await prisma.refund.update({
          where: { id: queued.id },
          data: { nextAttemptAt: new Date(0) },
        });

        await sendDueRefunds();

        expect((await row(queued.id)).status).toBe("failed");
      });

      it("checks a late success with Stripe before it counts", async () => {
        const { failed } = await refused();
        const old = {
          id: `re_922_late_${run}`,
          intent: failed.providerIntent!,
          amount: line,
          status: "failed",
          metadata: { refundId: failed.id },
        };
        stripeState.refunds.push(old);
        await prisma.refund.update({
          where: { id: failed.id },
          data: { providerReference: old.id },
        });
        const tell = () =>
          RefundSvc.handleWebhookRefundSucceeded({
            data: { object: { ...old, status: "succeeded" } },
          } as never);

        await tell();
        expect((await row(failed.id)).status).toBe("failed");

        // Nor is it taken for the one sent since.
        await prisma.refund.update({
          where: { id: failed.id },
          data: { status: "pending", providerReference: null },
        });
        await tell();
        expect(await row(failed.id)).toMatchObject({
          status: "pending",
          providerReference: null,
        });

        old.status = "succeeded";
        await tell();
        expect(await row(failed.id)).toMatchObject({
          status: "succeeded",
          providerReference: old.id,
        });
      });

      it("isn't sent when Stripe has one like it that we don't know", async () => {
        const { failed } = await refused();
        stripeState.refunds.push({
          id: `re_922_dashboard_${run}`,
          intent: failed.providerIntent!,
          amount: line,
          status: "succeeded",
        });

        await expect(
          RefundSvc.retryRefund(failed.id, admin),
        ).rejects.toMatchObject({ code: "REFUND_MAYBE_SENT" });
        expect(all()).toBe(line);
      });

      it("queues once when the same request runs again after a crash", async () => {
        const e = await paidEvent("approved");
        const key = `ev922-again-${run}-${++n}`;
        const ask = () =>
          AdminSvc.createItemizedRefund({
            kind: "asset",
            transactionId: e.kept.id,
            amount: 10,
            reason: "test",
            adminId: admin,
            idempotencyKey: key,
          });
        await ask();
        // The process died before it could save the answer.
        await prisma.requestIdempotencyKey.deleteMany({
          where: { requesterId: admin, idempotencyKey: key },
        });
        await ask();

        expect(all()).toBe(10);
        expect(
          await prisma.refund.count({
            where: { assetTransactionId: e.kept.id },
          }),
        ).toBe(1);
      });

      it("can't be closed by hand or rejected while it is being sent", async () => {
        const { failed } = await refused();
        stripeState.silent = true;
        await expect(RefundSvc.retryRefund(failed.id, admin)).rejects.toThrow();

        await expect(
          RefundSvc.resolveManual(failed.id, admin, "paid in cash"),
        ).rejects.toThrow(/on its way/);
        await expect(
          AdminSvc.resolveDispute(
            failed.id,
            "reject",
            { userId: admin, email: "a@example.com" } as never,
            "Not owed after all",
          ),
        ).rejects.toThrow(/on its way/);
      });
    });
  });
});
