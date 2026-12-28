import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { signTestSession } from "./helpers/test-session";

const refundsCreateMock = vi.fn(async () => ({
  id: `re_test_${Math.random().toString(36).slice(2)}`,
  status: "succeeded",
}));
vi.mock("stripe", () => ({
  default: class {
    refunds = { create: refundsCreateMock };
    checkout = { sessions: { create: vi.fn() } };
    paymentIntents = { retrieve: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));

const { default: app } = await import("../src/app");
const AdminSvc = (await import("../src/modules/admin/admin.service")).default;
const InvoiceSvc = (await import("../src/modules/payment/invoice.service"))
  .default;

/**
 * api#939: refunds are only sent through Stripe. The endpoints that recorded
 * one by hand change nothing, and the ones recorded before still count.
 */
describe("manual refunds are retired (api#939)", () => {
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
          name: "Manual refund retired test",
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
    const refunds = { bookingId: { in: bookingIds } };
    await prisma.payoutDeduction.deleteMany({ where: { refund: refunds } });
    await prisma.refund.deleteMany({ where: refunds });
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
    await prisma.requestIdempotencyKey.deleteMany({
      where: { requesterId: adminId },
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  /** A booking with one gear line, paid by card, and an old refund on it. */
  async function makeBooking(old: {
    amount: number;
    status: "succeeded" | "failed";
  }) {
    const total = 1000;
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
    const line = await prisma.eventAssetTransaction.create({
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
    eatIds.push(line.id);
    const invoice = await InvoiceSvc.createInvoice({
      payerId,
      items: [
        {
          amount: total,
          description: "Manual refund test line",
          sourceType: "event_asset_transaction" as never,
          sourceId: line.id,
        },
      ],
    });
    invoiceIds.push(invoice.id);
    const payment = await prisma.payment.create({
      data: {
        invoiceId: invoice.id,
        amount: total,
        method: "card",
        status: "paid",
        providerReference: `pi_test_${Math.random().toString(36).slice(2)}`,
      },
    });
    // As the retired endpoint wrote it: on the booking and the payment only.
    const refund = await prisma.refund.create({
      data: {
        bookingId: booking.id,
        paymentId: payment.id,
        amount: old.amount,
        status: old.status,
        reason: "test",
      },
    });
    return { bookingId: booking.id, lineId: line.id, payment, refund };
  }

  const tokenOf = (systemRole: "user" | "admin") =>
    signTestSession({
      userId: systemRole === "admin" ? adminId : payerId,
      email: `${systemRole}@test.com`,
      systemRole,
    });

  const post = (path: string, body: object, systemRole?: "user" | "admin") => {
    const req = request(app).post(`/api/v1/admin${path}`).send(body);
    return systemRole
      ? req.set("Authorization", `Bearer ${tokenOf(systemRole)}`)
      : req;
  };

  const endpoints = [
    [
      "POST /admin/refunds/manual",
      "refund.manual",
      (b: Awaited<ReturnType<typeof makeBooking>>) =>
        [
          "/refunds/manual",
          { bookingId: b.bookingId, amount: 100, reason: "cash" },
          b.bookingId,
        ] as const,
    ],
    [
      "POST /admin/refunds/:id/resolve-manual",
      "refund.resolve_manual",
      (b: Awaited<ReturnType<typeof makeBooking>>) =>
        [
          `/refunds/${b.refund.id}/resolve-manual`,
          { notes: "cash" },
          b.refund.id,
        ] as const,
    ],
  ] as const;

  describe.each(endpoints)("%s", (_, action, call) => {
    it("answers 401 and 403 before anything else, and audits neither", async () => {
      const [path, body, targetId] = call(
        await makeBooking({ amount: 400, status: "failed" }),
      );

      expect((await post(path, body)).status).toBe(401);
      expect((await post(path, body, "user")).status).toBe(403);
      expect(await prisma.auditLog.count({ where: { targetId } })).toBe(0);
    });

    it("answers 410 to an admin, changes no rows and audits the attempt", async () => {
      const b = await makeBooking({ amount: 400, status: "failed" });
      const [path, body, targetId] = call(b);

      const res = await post(path, body, "admin");

      expect(res.status).toBe(410);
      expect(res.body).toMatchObject({
        success: false,
        code: "MANUAL_REFUND_RETIRED",
        message: expect.stringContaining("through Stripe"),
      });
      expect(
        await prisma.refund.findMany({ where: { bookingId: b.bookingId } }),
      ).toEqual([b.refund]);
      expect(
        await prisma.payment.findUnique({ where: { id: b.payment.id } }),
      ).toEqual(b.payment);
      expect(refundsCreateMock).not.toHaveBeenCalled();
      expect(
        await prisma.auditLog.findMany({ where: { targetId } }),
      ).toMatchObject([
        {
          actorId: adminId,
          actorEmail: "admin@test.com",
          action,
          outcome: "refused",
          metadata: { refusedBecause: "MANUAL_REFUND_RETIRED" },
        },
      ]);
    });
  });

  it("answers 410 to an empty body too", async () => {
    const res = await post("/refunds/manual", {}, "admin");
    expect(res.status).toBe(410);
  });

  it.each([
    [
      "POST /payments/create",
      "payment.create_manual",
      (b: Awaited<ReturnType<typeof makeBooking>>) =>
        request(app).post("/api/v1/payments/create").send({
          bookingId: b.bookingId,
          amount: 500,
          paymentMethod: "cash",
          paymentType: "full",
          paymentStatus: "paid",
        }),
      (b: Awaited<ReturnType<typeof makeBooking>>) => b.bookingId,
    ],
    [
      "PUT /payments/:id",
      "payment.update_manual",
      (b: Awaited<ReturnType<typeof makeBooking>>) =>
        request(app)
          .put(`/api/v1/payments/${b.payment.id}`)
          .send({ paymentStatus: "refunded" }),
      (b: Awaited<ReturnType<typeof makeBooking>>) => b.payment.id,
    ],
  ] as const)(
    "%s is refused to everyone, writes nothing and audits an admin's attempt",
    async (_, action, call, target) => {
      const b = await makeBooking({ amount: 400, status: "failed" });
      const as = (role: "user" | "admin") =>
        call(b).set("Authorization", `Bearer ${tokenOf(role)}`);
      const payments = () =>
        prisma.payment.findMany({
          where: {
            invoice: {
              items: { some: { sourceId: { in: [b.lineId, b.bookingId] } } },
            },
          },
          orderBy: { id: "asc" },
        });
      const before = await payments();

      expect((await call(b)).status).toBe(401);
      expect((await as("user")).status).toBe(403);
      const res = await as("admin");

      expect(res.status).toBe(410);
      expect(res.body.code).toBe("MANUAL_PAYMENT_RETIRED");
      expect(await payments()).toEqual(before);
      expect(
        await prisma.auditLog.findMany({ where: { targetId: target(b) } }),
      ).toMatchObject([{ action, outcome: "refused", actorId: adminId }]);
    },
  );

  it("still counts an old manual refund against what can be refunded", async () => {
    const { lineId, refund } = await makeBooking({
      amount: 700,
      status: "succeeded",
    });
    const give = (amount: number) =>
      AdminSvc.createItemizedRefund({
        kind: "asset",
        transactionId: lineId,
        amount,
        reason: "test",
        adminId,
        idempotencyKey: `retired-${runId}-${amount}`,
      });

    await expect(give(301)).rejects.toThrow("remaining: 300");
    expect(refundsCreateMock).not.toHaveBeenCalled();

    await give(300);
    expect(refundsCreateMock).toHaveBeenCalledTimes(1);
    expect(
      await prisma.refund.findUnique({ where: { id: refund.id } }),
    ).toEqual(refund);
  });
});
