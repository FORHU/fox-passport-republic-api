import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import {
  auditFinancialIntegrity,
  auditStripeReadOnly,
  auditTarget,
} from "../tools/audit-financial-integrity";
import Stripe from "stripe";

const run = Date.now();
const codes = (checks: Awaited<ReturnType<typeof auditFinancialIntegrity>>) =>
  new Set(checks.filter((check) => check.rows.length).map((check) => check.code));

describe("read-only financial integrity audit", () => {
  let ownerId: string;
  let citizenId: string;
  let invoiceId: string;
  let paymentId: string;
  let assetId: string;
  let assetBookingId: string;
  const refundIds: string[] = [];
  const payoutIds: string[] = [];
  const deductionIds: string[] = [];
  const sourceId = `audit-source-${run}`;

  beforeAll(async () => {
    const user = (name: string) => prisma.user.create({
      data: {
        email: `financial-audit-${name}-${run}@test.com`,
        username: `financial_audit_${name}_${run}`,
        password: "pw",
        name: `Audit ${name}`,
        isEmailVerified: true,
      },
    });
    const owner = await user("owner");
    const citizen = await user("citizen");
    ownerId = owner.id;
    citizenId = citizen.id;

    const invoice = await prisma.invoice.create({
      data: {
        payerId: citizenId,
        subtotalAmount: 100,
        discountedSubtotal: 100,
        grossAmount: 100,
        status: "paid",
      },
    });
    invoiceId = invoice.id;
    const payment = await prisma.payment.create({
      data: {
        invoiceId,
        amount: 100,
        method: "stripe",
        status: "paid",
        providerReference: `pi_audit_${run}`,
      },
    });
    paymentId = payment.id;

    const overRefund = await prisma.refund.create({
      data: {
        paymentId,
        amount: 110,
        status: "succeeded",
        providerReference: `re_audit_over_${run}`,
      },
    });
    refundIds.push(overRefund.id);
    const missingReference = await prisma.refund.create({
      data: { paymentId, amount: 3, status: "succeeded" },
    });
    refundIds.push(missingReference.id);
    const failed = await prisma.refund.create({
      data: { paymentId, amount: 5, status: "failed" },
    });
    refundIds.push(failed.id);
    const succeeded = await prisma.refund.create({
      data: {
        paymentId,
        amount: 5,
        status: "succeeded",
        providerReference: `re_audit_match_${run}`,
      },
    });
    refundIds.push(succeeded.id);
    const missingOnStripe = await prisma.refund.create({
      data: {
        paymentId,
        amount: 9,
        status: "succeeded",
        providerReference: `re_missing_on_stripe_${run}`,
      },
    });
    refundIds.push(missingOnStripe.id);
    const rejected = await prisma.refund.create({
      data: {
        paymentId,
        amount: 7,
        status: "failed",
        providerReference: `re_audit_rejected_${run}`,
      },
    });
    refundIds.push(rejected.id);
    await prisma.auditLog.create({
      data: {
        actorId: ownerId,
        actorEmail: owner.email,
        action: "refund.dispute.reject",
        targetId: rejected.id,
        outcome: "allowed",
      },
    });

    const asset = await prisma.asset.create({
      data: {
        ownerId,
        name: `Audit gear ${run}`,
        description: "test fixture",
        category: "equipment",
        quantity: 1,
        price: 100,
        billingRate: "daily",
        status: "available",
      },
    });
    assetId = asset.id;
    const booking = await prisma.assetBooking.create({
      data: {
        assetId,
        userId: citizenId,
        startDate: new Date("2027-01-01T00:00:00Z"),
        endDate: new Date("2027-01-02T00:00:00Z"),
        totalAmount: 100,
        platformFeeAmount: 5,
        status: "completed",
        paymentStatus: "paid",
        stripePaymentId: `pi_audit_asset_${run}`,
      },
    });
    assetBookingId = booking.id;
    await prisma.payment.create({
      data: {
        assetBookingId,
        amount: 100,
        method: "stripe",
        status: "paid",
        providerReference: `pi_audit_asset_${run}`,
      },
    });

    const payout = (suffix: string, extra: Parameters<typeof prisma.payout.create>[0]["data"] = {}) =>
      prisma.payout.create({
      data: {
        providerId: ownerId,
        sourceType: "event_asset_transaction",
          sourceId: `${sourceId}-${suffix}`,
          allocationAmount: 100,
          payoutAmount: 100,
          status: "paid",
          ...extra,
        },
      });
    const noTransfer = await payout("no-transfer", { itemRefundAmount: 20 });
    payoutIds.push(noTransfer.id);
    const duplicateA = await payout("duplicate-a", { providerReference: `tr_duplicate_${run}` });
    const duplicateB = await payout("duplicate-b", { providerReference: `tr_duplicate_${run}` });
    payoutIds.push(duplicateA.id, duplicateB.id);
    const voided = await payout("source-refunded", {
      status: "failed",
      providerReference: null,
      failureReason: "source_refunded",
    });
    payoutIds.push(voided.id);
    const investor = await prisma.payout.create({
      data: {
        providerId: citizenId,
        sourceType: "investor_revenue_share",
        sourceId,
        allocationAmount: 25,
        payoutAmount: 25,
        status: "paid",
      },
    });
    payoutIds.push(investor.id);
    const sharedSource = await prisma.payout.create({
      data: {
        providerId: ownerId,
        sourceType: "event_venue_transaction",
        sourceId,
        allocationAmount: 75,
        payoutAmount: 75,
        status: "paid",
      },
    });
    payoutIds.push(sharedSource.id);
    const deduction = await prisma.payoutDeduction.create({
      data: {
        key: `audit-deduction-${run}`,
        providerId: ownerId,
        sourceType: "event_venue_transaction",
        sourceId,
        amount: 10,
        refundId: overRefund.id,
      },
    });
    deductionIds.push(deduction.id);
  });

  afterAll(async () => {
    if (deductionIds.length) await prisma.payoutDeduction.deleteMany({ where: { id: { in: deductionIds } } });
    if (payoutIds.length) await prisma.payout.deleteMany({ where: { id: { in: payoutIds } } });
    if (refundIds.length) await prisma.refund.deleteMany({ where: { id: { in: refundIds } } });
    if (assetBookingId) await prisma.assetBooking.deleteMany({ where: { id: assetBookingId } });
    if (paymentId) await prisma.payment.deleteMany({ where: { OR: [{ id: paymentId }, { assetBookingId }] } });
    if (invoiceId) await prisma.invoice.deleteMany({ where: { id: invoiceId } });
    if (assetId) await prisma.asset.deleteMany({ where: { id: assetId } });
    if (ownerId && citizenId) await prisma.user.deleteMany({ where: { id: { in: [ownerId, citizenId] } } });
    await prisma.$disconnect();
  });

  it("reports database findings without exposing user names or emails", async () => {
    const before = await prisma.auditLog.count({ where: { actorId: ownerId } });
    const checks = await auditFinancialIntegrity();
    const after = await prisma.auditLog.count({ where: { actorId: ownerId } });
    const found = codes(checks);

    for (const code of [
      "DUPLICATE_TRANSFER_REFERENCE",
      "PAID_PAYOUT_WITHOUT_TRANSFER",
      "REFUND_WITHOUT_STRIPE_REFERENCE",
      "REJECTED_REFUND_STILL_COUNTS",
      "FAILED_REFUND_WITH_MATCHING_SUCCESS",
      "REFUNDS_EXCEED_RECORDED_PAYMENT",
      "PARTIAL_REFUND_VOIDED_PAYOUT",
      "ITEM_REFUND_RECOVERY_DEBT",
      "COMPLETED_BOOKING_WITHOUT_PAYOUT",
      "INVESTOR_DEDUCTION_NOT_SHARED",
      "INVOICE_REFUND_STATUS_MISMATCH",
    ]) expect(found.has(code), code).toBe(true);
    expect(after).toBe(before);
    const serialized = JSON.stringify(checks);
    expect(serialized).not.toContain("financial-audit-owner");
    expect(serialized).not.toContain("@test.com");
  });

  it("compares a Stripe test snapshot without writing database rows", async () => {
    const transfers = [
      { id: `tr_external_${run}`, amount: 1000, currency: "php", metadata: {} },
      { id: `tr_dup_a_${run}`, amount: 1000, currency: "php", metadata: { payoutId: payoutIds[0] } },
      { id: `tr_dup_b_${run}`, amount: 1000, currency: "usd", metadata: { payoutId: payoutIds[0] } },
    ];
    const refunds = [
      { id: `re_external_${run}`, amount: 500, currency: "php", metadata: {} },
    ];
    const fakeStripe = {
      transfers: { list: async function* () { yield* transfers; } },
      refunds: { list: async function* () { yield* refunds; } },
    } as unknown as Stripe;
    const report = await auditStripeReadOnly(fakeStripe);
    expect(report.find((check) => check.code === "STRIPE_DUPLICATE_PAYOUT_TRANSFERS")?.rows).toHaveLength(1);
    expect(report.find((check) => check.code === "STRIPE_TRANSFER_WITHOUT_PAYOUT")?.rows)
      .toEqual(expect.arrayContaining([expect.objectContaining({ bookingId: `tr_external_${run}` })]));
    expect(report.find((check) => check.code === "STRIPE_REFUND_WITHOUT_INTERNAL_ROW")?.rows)
      .toEqual(expect.arrayContaining([expect.objectContaining({ bookingId: `re_external_${run}` })]));
    expect(report.find((check) => check.code === "INTERNAL_REFUND_MISSING_ON_STRIPE")?.rows)
      .toEqual(expect.arrayContaining([expect.objectContaining({ bookingId: refundIds[3] })]));
    expect(report.find((check) => check.code === "STRIPE_DUPLICATE_PAYOUT_TRANSFERS")?.rows[0].amount)
      .toBeNull();
  });

  it("requires the exact host and database before running the CLI", () => {
    const target = auditTarget("postgresql://admin:password@localhost:5433/foxpassport_copy");
    expect(target).toEqual({ host: "localhost:5433", database: "foxpassport_copy" });
  });
});
