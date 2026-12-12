import { afterAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";

/**
 * The itemized-refund foreign keys (api#682, audit DB-01). They were dropped
 * three times by auto-generated migrations because the schema didn't declare
 * them; these pin that they exist and behave as the schema says.
 */
describe("refund itemized foreign keys", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const refundIds: string[] = [];

  afterAll(async () => {
    await prisma.refund.deleteMany({ where: { id: { in: refundIds } } });
  });

  it("has all three constraints, each ON DELETE SET NULL", async () => {
    const rows = await prisma.$queryRaw<{ conname: string; confdeltype: string }[]>`
      SELECT conname, confdeltype::text AS confdeltype FROM pg_constraint
      WHERE conname IN (
        'refunds_assetTransactionId_fkey',
        'refunds_serviceTransactionId_fkey',
        'refunds_initiatedByAdminId_fkey'
      )
      ORDER BY conname`;
    expect(rows).toEqual([
      { conname: "refunds_assetTransactionId_fkey", confdeltype: "n" },
      { conname: "refunds_initiatedByAdminId_fkey", confdeltype: "n" },
      { conname: "refunds_serviceTransactionId_fkey", confdeltype: "n" },
    ]);
  });

  it("refuses a refund for a line that doesn't exist", async () => {
    await expect(
      prisma.refund.create({
        data: { amount: 1, assetTransactionId: `missing-line-${run}` },
      }),
    ).rejects.toMatchObject({ code: "P2003" });
    await expect(
      prisma.refund.create({
        data: { amount: 1, serviceTransactionId: `missing-line-${run}` },
      }),
    ).rejects.toMatchObject({ code: "P2003" });
  });

  it("keeps the refund and clears the admin when that admin is deleted", async () => {
    const admin = await prisma.user.create({
      data: {
        email: `refund-admin-${run}@test.com`,
        username: `refund_admin_${run}`,
        password: "pw",
        name: "Refund admin",
      },
    });
    const refund = await prisma.refund.create({
      data: { amount: 5, initiatedByAdminId: admin.id },
    });
    refundIds.push(refund.id);

    await prisma.user.delete({ where: { id: admin.id } });

    const after = await prisma.refund.findUnique({ where: { id: refund.id } });
    expect(after).not.toBeNull();
    expect(after?.initiatedByAdminId).toBeNull();
  });
});
