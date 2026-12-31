import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";

/**
 * Stripe Checkout payments that don't settle on the spot, and an invoice paid
 * twice through two open Checkout pages. Real database, Stripe mocked.
 */
let mockEvent: { id: string; type: string; data: { object: any } } | null =
  null;
const refundsCreate = vi.hoisted(() => vi.fn());

vi.mock("stripe", () => ({
  default: class {
    webhooks = { constructEvent: vi.fn(() => mockEvent) };
    refunds = { create: refundsCreate };
  },
}));

import app from "../src/app";
import PaymentPayoutSvc from "../src/modules/payment/payout.service";
import InvoiceSvc from "../src/modules/payment/invoice.service";

const run = `delayed-${Date.now()}`;

const deliver = (
  type: string,
  object: Record<string, unknown>,
  delivery = "a",
) => {
  mockEvent = {
    id: `evt_${delivery}_${type}_${object.id}_${run}`,
    type,
    data: { object },
  };
  return request(app)
    .post("/api/v1/payments/webhook")
    .set("stripe-signature", "test-signature")
    .set("Content-Type", "application/json")
    .send(JSON.stringify({ type }));
};

describe("Checkout payments that settle later, or twice", () => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  const invoiceIds: string[] = [];
  let userId = "";

  beforeAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
    refundsCreate.mockImplementation(async () => ({
      id: `re_${run}`,
      status: "succeeded",
    }));
    const user = await prisma.user.create({
      data: { email: `${run}@example.com`, name: "Delayed Payer" },
    });
    userId = user.id;
  });

  afterAll(async () => {
    if (secret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = secret;
    const where = { invoiceId: { in: invoiceIds } };
    await prisma.refund.deleteMany({ where: { payment: where } });
    await prisma.checkout.deleteMany({ where });
    await prisma.payment.deleteMany({ where });
    await prisma.invoiceItem.deleteMany({ where });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await prisma.paymentProviderEvent.deleteMany({
      where: { providerEventId: { endsWith: run } },
    });
    await prisma.notification.deleteMany({ where: { userId } });
    await prisma.user.delete({ where: { id: userId } });
  });

  const open = async (tag: string, sessions = 1) => {
    const invoice = await InvoiceSvc.createInvoice({
      payerId: userId,
      items: [
        {
          amount: 1000,
          description: tag,
          sourceType: "sponsorship" as any,
          sourceId: `${tag}-${run}`,
        },
      ],
    });
    invoiceIds.push(invoice.id);
    const ids = Array.from(
      { length: sessions },
      (_, i) => `cs_${tag}${i}_${run}`,
    );
    for (const [i, providerSessionId] of ids.entries()) {
      await prisma.checkout.create({
        data: {
          invoiceId: invoice.id,
          provider: "stripe",
          providerSessionId,
          // Opening checkout again expires the earlier row here.
          status: i === ids.length - 1 ? "active" : "expired",
        },
      });
    }
    const session = (i: number, payment_status: string) => ({
      id: ids[i],
      payment_intent: `pi_${tag}${i}_${run}`,
      payment_status,
      amount_total: Math.round(invoice.grossAmount.toNumber() * 100),
      currency: "php",
    });
    const state = async () => ({
      invoice: (
        await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
      ).status,
      payments: await prisma.payment.findMany({
        where: { invoiceId: invoice.id },
        orderBy: { createdAt: "asc" },
        include: { refunds: true },
      }),
    });
    return { invoice, session, state };
  };

  it("doesn't mark an invoice paid while the money is still on its way", async () => {
    const { session, state } = await open("wait");
    const res = await deliver(
      "checkout.session.completed",
      session(0, "unpaid"),
    );
    expect(res.status).toBe(200);
    const after = await state();
    expect(after.invoice).toBe("pending");
    expect(after.payments.filter((p) => p.status === "paid")).toEqual([]);
  });

  it("marks it paid when the money arrives", async () => {
    const { session, state } = await open("arrive");
    await deliver("checkout.session.completed", session(0, "unpaid"));
    const res = await deliver(
      "checkout.session.async_payment_succeeded",
      session(0, "paid"),
    );
    expect(res.status).toBe(200);
    const after = await state();
    expect(after.invoice).toBe("paid");
    expect(after.payments.map((p) => p.status)).toEqual(["paid"]);
  });

  it("leaves it open to pay again when the money never arrives", async () => {
    const { session, state } = await open("fail");
    await deliver("checkout.session.completed", session(0, "unpaid"));
    await deliver(
      "checkout.session.async_payment_failed",
      session(0, "unpaid"),
    );
    const after = await state();
    expect(after.invoice).toBe("pending");
    expect(after.payments.filter((p) => p.status === "paid")).toEqual([]);
  });

  it("finishes the first payment when Stripe repeats it after a second", async () => {
    const { session, state } = await open("again", 2);
    await deliver("checkout.session.completed", session(1, "paid"));
    await deliver("checkout.session.completed", session(0, "paid"));
    const allocate = vi.spyOn(PaymentPayoutSvc, "allocatePayouts");
    // New event ids: the same news, not the same delivery.
    await deliver("checkout.session.completed", session(1, "paid"), "b");
    expect(allocate).toHaveBeenCalledTimes(1);
    await deliver("checkout.session.completed", session(0, "paid"), "b");
    expect(allocate).toHaveBeenCalledTimes(1);
    allocate.mockRestore();
    const after = await state();
    expect(after.invoice).toBe("paid");
    expect(after.payments.map((p) => p.refunds.length).sort()).toEqual([0, 1]);
  });

  it("gives back a payment that lands after the first one was refunded", async () => {
    const { invoice, session, state } = await open("late", 2);
    await deliver("checkout.session.completed", session(1, "paid"));
    await prisma.payment.updateMany({
      where: { invoiceId: invoice.id },
      data: { status: "refunded" },
    });
    await prisma.invoice.update({
      where: { id: invoice.id },
      data: { status: "refunded" },
    });
    await deliver("checkout.session.completed", session(0, "paid"));
    const after = await state();
    expect(after.invoice).toBe("refunded");
    expect(after.payments.map((p) => p.refunds.length).sort()).toEqual([0, 1]);
  });

  it("gives back a second payment of the same invoice", async () => {
    const { invoice, session, state } = await open("twice", 2);
    await deliver("checkout.session.completed", session(1, "paid"));
    const res = await deliver("checkout.session.completed", session(0, "paid"));
    expect(res.status).toBe(200);
    const after = await state();
    expect(after.invoice).toBe("paid");
    const first = after.payments.find((p) =>
      p.providerReference?.startsWith("pi_twice1"),
    );
    const extra = after.payments.find((p) =>
      p.providerReference?.startsWith("pi_twice0"),
    );
    expect(first?.refunds).toEqual([]);
    expect(extra?.refunds).toHaveLength(1);
    expect(extra?.refunds[0].amount.toNumber()).toBe(
      invoice.grossAmount.toNumber(),
    );
  });
});
