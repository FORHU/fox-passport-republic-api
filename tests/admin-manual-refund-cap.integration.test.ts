import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { prisma } from "../src/utils/prisma";

// A manual refund is bookkeeping only: Stripe must never be called.
const refundsCreateMock = vi.fn();
vi.mock("stripe", () => ({
  default: class {
    refunds = { create: refundsCreateMock };
    checkout = { sessions: { create: vi.fn() } };
    paymentIntents = { retrieve: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));

const AdminSvc = (await import("../src/modules/admin/admin.service")).default;
const InvoiceSvc = (await import("../src/modules/payment/invoice.service"))
  .default;

/**
 * DEC-004 (api#708): a manual refund may never exceed what is left on the
 * payment — captured amount minus refunds that succeeded or are pending.
 */
describe("AdminSvc.createManualRefund — capped at the remaining refundable amount", () => {
  const runId = Math.random().toString(36).substring(7);
  let payerId: string;
  let providerId: string;
  let adminId: string;
  let eventId: string;
  const userIds: string[] = [];
  const bookingIds: string[] = [];
  const assetIds: string[] = [];
  const eatIds: string[] = [];
  const invoiceIds: string[] = [];

  beforeAll(async () => {
    const mk = (tag: string, extra: object = {}) =>
      prisma.user.create({
        data: {
          email: `manual_refund_${tag}_${runId}@test.com`,
          password: "pw",
          name: tag,
          ...extra,
        },
      });
    payerId = (await mk("payer")).id;
    providerId = (await mk("provider")).id;
    adminId = (await mk("admin", { systemRole: "admin" })).id;
    userIds.push(payerId, providerId, adminId);

    eventId = (
      await prisma.event.create({
        data: {
          clientId: payerId,
          organizerId: payerId,
          name: "Manual refund cap test",
          description: "desc",
          eventCategory: "corporate",
          startAt: new Date(),
          endAt: new Date(),
          guestCount: 5,
          totalAmount: 12960,
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.refund.deleteMany({
      where: { bookingId: { in: bookingIds } },
    });
    await prisma.payment.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await prisma.eventAssetTransaction.deleteMany({
      where: { id: { in: eatIds } },
    });
    await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
    await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
    await prisma.event.delete({ where: { id: eventId } });
    await prisma.auditLog.deleteMany({ where: { actorId: adminId } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.$executeRaw`DELETE FROM request_idempotency_keys WHERE endpoint = 'POST /admin/refunds/manual'`;
  });

  /** A booking whose invoice carries [payments], each with its own status. */
  async function makeBooking(
    payments: { amount: number; status: "paid" | "pending" }[],
  ) {
    const total = payments.reduce((s, p) => s + p.amount, 0);
    const booking = await prisma.booking.create({
      data: {
        eventId,
        userId: payerId,
        guestCount: 1,
        totalAmount: total,
        startAt: new Date(),
        endAt: new Date(),
      },
    });
    bookingIds.push(booking.id);
    const asset = await prisma.asset.create({
      data: {
        ownerId: providerId,
        category: "equipment",
        name: `Manual refund asset ${Math.random().toString(36).slice(2)}`,
        description: "desc",
        quantity: 1,
        price: total,
        billingRate: "daily",
        status: "available",
      },
    });
    assetIds.push(asset.id);
    const eat = await prisma.eventAssetTransaction.create({
      data: {
        eventId,
        bookingId: booking.id,
        providerId,
        assetId: asset.id,
        quantity: 1,
        agreedPrice: total,
        status: "approved",
      },
    });
    eatIds.push(eat.id);
    const invoice = await InvoiceSvc.createInvoice({
      payerId,
      items: [
        {
          amount: total,
          description: "Manual refund test line",
          sourceType: "event_asset_transaction" as never,
          sourceId: eat.id,
        },
      ],
    });
    invoiceIds.push(invoice.id);
    const rows = [];
    for (const p of payments) {
      rows.push(
        await prisma.payment.create({
          data: {
            invoiceId: invoice.id,
            amount: p.amount,
            method: "card",
            status: p.status,
            providerReference: `pi_test_${Math.random().toString(36).slice(2)}`,
          },
        }),
      );
    }
    return { bookingId: booking.id, payments: rows };
  }

  const refund = (bookingId: string, amount: number, extra: object = {}) =>
    AdminSvc.createManualRefund({
      bookingId,
      amount,
      reason: "test",
      adminId,
      adminEmail: "admin@test.com",
      ...extra,
    });

  const refundedOn = async (paymentId: string) =>
    Number(
      (
        await prisma.refund.aggregate({
          _sum: { amount: true },
          where: { paymentId, status: { in: ["succeeded", "pending"] } },
        })
      )._sum.amount ?? 0,
    );

  it("refuses an amount above what was paid (the ₱99,999 on ₱12,960 case)", async () => {
    const { bookingId, payments } = await makeBooking([
      { amount: 12960, status: "paid" },
    ]);
    await expect(refund(bookingId, 99999)).rejects.toMatchObject({
      status: 409,
      code: "REFUND_EXCEEDS_REMAINING",
    });
    expect(await refundedOn(payments[0].id)).toBe(0);
    expect(refundsCreateMock).not.toHaveBeenCalled();
  });

  it("allows the exact remaining amount, then refuses even one centavo more", async () => {
    const { bookingId, payments } = await makeBooking([
      { amount: 12960, status: "paid" },
    ]);
    await refund(bookingId, 5000);
    await refund(bookingId, 7960);
    expect(await refundedOn(payments[0].id)).toBe(12960);
    await expect(refund(bookingId, 0.01)).rejects.toMatchObject({
      status: 409,
    });
  });

  it("counts a pending refund against the remaining balance", async () => {
    const { bookingId, payments } = await makeBooking([
      { amount: 1000, status: "paid" },
    ]);
    await prisma.refund.create({
      data: {
        bookingId,
        paymentId: payments[0].id,
        amount: 700,
        status: "pending",
      },
    });
    await expect(refund(bookingId, 301)).rejects.toMatchObject({
      status: 409,
    });
    await refund(bookingId, 300);
    expect(await refundedOn(payments[0].id)).toBe(1000);
  });

  it("reports nothing left, never a negative, on an already over-refunded payment", async () => {
    const { bookingId, payments } = await makeBooking([
      { amount: 1000, status: "paid" },
    ]);
    // A row written before the cap existed, larger than the payment.
    await prisma.refund.create({
      data: {
        bookingId,
        paymentId: payments[0].id,
        amount: 5000,
        status: "succeeded",
      },
    });
    await expect(refund(bookingId, 1)).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining("remaining: 0.00"),
    });
  });

  it("waits for a failed refund to be dealt with, which can still be sent (api#927)", async () => {
    const { bookingId, payments } = await makeBooking([
      { amount: 1000, status: "paid" },
    ]);
    await prisma.refund.create({
      data: {
        bookingId,
        paymentId: payments[0].id,
        amount: 1000,
        status: "failed",
      },
    });
    await expect(refund(bookingId, 1000)).rejects.toMatchObject({
      status: 409,
      code: "REFUND_FAILED_BEFORE",
    });
    expect(await refundedOn(payments[0].id)).toBe(0);
  });

  it("lets only as many concurrent requests through as the balance covers", async () => {
    const { bookingId, payments } = await makeBooking([
      { amount: 12960, status: "paid" },
    ]);
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map(() => refund(bookingId, 5000)),
    );
    const ok = results.filter((r) => r.status === "fulfilled").length;
    expect(ok).toBe(2);
    expect(await refundedOn(payments[0].id)).toBe(10000);
  });

  it("records a replayed Idempotency-Key once", async () => {
    const { bookingId, payments } = await makeBooking([
      { amount: 1000, status: "paid" },
    ]);
    const key = `manual-${runId}-${Math.random().toString(36).slice(2)}`;
    const first = (await refund(bookingId, 400, {
      idempotencyKey: key,
    })) as { id: string };
    const second = (await refund(bookingId, 400, {
      idempotencyKey: key,
    })) as { id: string };
    expect(second.id).toBe(first.id);
    expect(await refundedOn(payments[0].id)).toBe(400);
  });

  it("refuses a booking with no paid payment, and a zero amount", async () => {
    const { bookingId } = await makeBooking([
      { amount: 1000, status: "pending" },
    ]);
    await expect(refund(bookingId, 10)).rejects.toMatchObject({
      status: 409,
    });
    const paid = await makeBooking([{ amount: 1000, status: "paid" }]);
    await expect(refund(paid.bookingId, 0)).rejects.toMatchObject({
      status: 400,
    });
  });

  it("asks which payment when a booking has two paid payments, and caps each one", async () => {
    const { bookingId, payments } = await makeBooking([
      { amount: 600, status: "paid" },
      { amount: 400, status: "paid" },
    ]);
    await expect(refund(bookingId, 100)).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      refund(bookingId, 401, { paymentId: payments[1].id }),
    ).rejects.toMatchObject({ status: 409 });
    await refund(bookingId, 400, { paymentId: payments[1].id });
    expect(await refundedOn(payments[1].id)).toBe(400);
    expect(await refundedOn(payments[0].id)).toBe(0);
  });

  it("writes an audit row for allowed and refused attempts", async () => {
    const { bookingId } = await makeBooking([{ amount: 1000, status: "paid" }]);
    await refund(bookingId, 200);
    await expect(refund(bookingId, 5000)).rejects.toBeTruthy();
    const rows = await prisma.auditLog.findMany({
      where: { actorId: adminId, targetId: bookingId, action: "refund.manual" },
      orderBy: { createdAt: "asc" },
    });
    expect(rows.map((r) => r.outcome)).toEqual(["allowed", "refused"]);
    expect(rows[1].metadata).toMatchObject({
      amount: "5000",
      remaining: "800",
      paid: "1000",
    });
  });
});
