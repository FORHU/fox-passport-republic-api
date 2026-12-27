import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { prisma } from "../src/utils/prisma";
import AccountDeletionSvc from "../src/modules/account-deletion/account-deletion.service";

/**
 * api#902: DEC-005 refuses deletion while a refund is still owed to the
 * person. Gear and service refunds carry only their own booking, and
 * checkout refunds only the payment, so the check used to count package
 * refunds alone and let these through.
 */
describe("account deletion waits for any pending refund (api#902)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const users: string[] = [];
  let owner = "";
  let asset = "";
  let service = "";
  const day = (n: number) => new Date(Date.now() - n * 86_400_000);

  const person = async (tag: string) => {
    const u = await prisma.user.create({
      data: {
        email: `refdel_${tag}_${run}@test.com`,
        password: "pw",
        name: `Refund ${tag}`,
      },
    });
    users.push(u.id);
    return u.id;
  };

  const refused = async (userId: string) => {
    try {
      await AccountDeletionSvc.anonymize(userId);
      return null;
    } catch (e) {
      return e as Error & { status?: number; code?: string };
    }
  };

  /** A cancelled gear booking, so only the refund is still open. */
  const gearRefund = async (userId: string) => {
    const b = await prisma.assetBooking.create({
      data: {
        assetId: asset,
        userId,
        startDate: day(3),
        endDate: day(2),
        totalAmount: 1000,
        status: "cancelled",
        paymentStatus: "paid",
      },
    });
    return prisma.refund.create({
      data: { assetBookingId: b.id, amount: 1000, status: "pending" },
    });
  };

  beforeAll(async () => {
    owner = await person("owner");
    const listing = {
      ownerId: owner,
      description: "x",
      price: 1000,
      billingRate: "daily" as const,
      status: "available" as const,
    };
    asset = (
      await prisma.asset.create({
        data: { ...listing, category: "equipment", name: `Gear ${run}` },
      })
    ).id;
    service = (
      await prisma.service.create({
        data: { ...listing, category: "entertainment", name: `Act ${run}` },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.refund.deleteMany({
      where: {
        OR: [
          { assetBooking: { userId: { in: users } } },
          { serviceBooking: { userId: { in: users } } },
          { payment: { invoice: { payerId: { in: users } } } },
        ],
      },
    });
    await prisma.payment.deleteMany({
      where: { invoice: { payerId: { in: users } } },
    });
    await prisma.invoice.deleteMany({ where: { payerId: { in: users } } });
    await prisma.assetBooking.deleteMany({ where: { userId: { in: users } } });
    await prisma.serviceBooking.deleteMany({
      where: { userId: { in: users } },
    });
    await prisma.asset.deleteMany({ where: { id: asset } });
    await prisma.service.deleteMany({ where: { id: service } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("refuses while a gear refund is pending, then deletes once it's paid", async () => {
    const id = await person("gear");
    const refund = await gearRefund(id);

    const e = await refused(id);
    expect(e?.status).toBe(409);
    expect(e?.code).toBe("ACCOUNT_HAS_OBLIGATIONS");
    expect(e?.message).toContain("1 pending refunds");
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id } })).deletedAt,
    ).toBeNull();

    await prisma.refund.update({
      where: { id: refund.id },
      data: { status: "succeeded" },
    });
    expect(await refused(id)).toBeNull();
  });

  it("refuses while a service refund is pending", async () => {
    const id = await person("service");
    const b = await prisma.serviceBooking.create({
      data: {
        serviceId: service,
        userId: id,
        scheduledDate: day(2),
        location: "Manila",
        totalAmount: 1000,
        status: "cancelled",
        paymentStatus: "paid",
      },
    });
    await prisma.refund.create({
      data: { serviceBookingId: b.id, amount: 1000, status: "pending" },
    });

    expect((await refused(id))?.message).toContain("1 pending refunds");
  });

  it("refuses while a checkout refund on their payment is pending", async () => {
    const id = await person("checkout");
    const invoice = await prisma.invoice.create({
      data: {
        payerId: id,
        subtotalAmount: 1000,
        grossAmount: 1000,
        status: "paid",
      },
    });
    const payment = await prisma.payment.create({
      data: {
        invoiceId: invoice.id,
        amount: 1000,
        method: "stripe",
        status: "paid",
      },
    });
    await prisma.refund.create({
      data: { paymentId: payment.id, amount: 1000, status: "pending" },
    });

    expect((await refused(id))?.message).toContain("1 pending refunds");
  });

  it("doesn't hold the listing's owner to the customer's refund", async () => {
    const customer = await person("customer");
    const provider = await person("provider");
    const gear = await prisma.asset.create({
      data: {
        ownerId: provider,
        description: "x",
        price: 1000,
        billingRate: "daily",
        status: "available",
        category: "equipment",
        name: `Owned ${run}`,
      },
    });
    const b = await prisma.assetBooking.create({
      data: {
        assetId: gear.id,
        userId: customer,
        startDate: day(3),
        endDate: day(2),
        totalAmount: 1000,
        status: "cancelled",
        paymentStatus: "paid",
      },
    });
    await prisma.refund.create({
      data: { assetBookingId: b.id, amount: 1000, status: "pending" },
    });

    const open = await AccountDeletionSvc.openObligations(provider);
    expect(open).not.toHaveProperty("pendingRefunds");
    await prisma.refund.deleteMany({ where: { assetBookingId: b.id } });
    await prisma.assetBooking.delete({ where: { id: b.id } });
    await prisma.asset.delete({ where: { id: gear.id } });
  });
});
