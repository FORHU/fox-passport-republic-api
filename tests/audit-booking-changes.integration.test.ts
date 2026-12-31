import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import {
  auditBookingChanges,
  type AuditCheck,
} from "../tools/audit-booking-changes";

/**
 * api#851: the audit finds what the old booking changes left behind, says
 * nothing about bookings that are in order, and can't write.
 */
const run = Date.now();
const day = (n: number) => new Date(Date.UTC(2027, 0, n));

describe("audit of past booking changes", () => {
  let owner: string;
  let citizen: string;
  let asset: string;
  let service: string;
  let checks: AuditCheck[];
  const ids: Record<string, string> = {};

  const makeUser = async (name: string) =>
    (
      await prisma.user.create({
        data: {
          email: `audit-${name}-${run}@test.com`,
          username: `audit_${name}_${run}`,
          password: "pw",
          name: `Audit ${name}`,
          isEmailVerified: true,
        },
      })
    ).id;

  /** A paid gear booking of 1,050 that a change took to `total`. */
  const gear = async (
    name: string,
    total: number,
    change: Partial<Prisma.BookingEditRequestUncheckedCreateInput>,
    booking: Partial<Prisma.AssetBookingUncheckedCreateInput> = {},
  ) => {
    const b = await prisma.assetBooking.create({
      data: {
        assetId: asset,
        userId: citizen,
        startDate: day(1),
        endDate: day(2),
        totalAmount: total,
        platformFeeAmount: 50,
        status: "confirmed",
        paymentStatus: "paid",
        stripePaymentId: `pi_${name}_${run}`,
        ...booking,
      },
    });
    await prisma.payment.create({
      data: {
        assetBookingId: b.id,
        amount: 1050,
        method: "stripe",
        status: "paid",
        providerReference: `pi_${name}_${run}`,
      },
    });
    const r = await prisma.bookingEditRequest.create({
      data: {
        assetBookingId: b.id,
        requestedById: citizen,
        status: "approved",
        proposedQuantity: 2,
        currentTotalAmount: 1050,
        proposedTotalAmount: total,
        priceDelta: total - 1050,
        appliedAt: day(1),
        expiresAt: day(3),
        ...change,
      },
    });
    ids[name] = b.id;
    return { booking: b.id, request: r.id };
  };

  const found = (name: string) =>
    checks
      .filter((c) => c.rows.some((r) => r.bookingId === ids[name]))
      .map((c) => c.code)
      .sort();
  const amount = (code: string, name: string) =>
    Number(
      checks
        .find((c) => c.code === code)!
        .rows.find((r) => r.bookingId === ids[name])!.amount,
    );

  beforeAll(async () => {
    owner = await makeUser("owner");
    citizen = await makeUser("citizen");
    const listing = {
      ownerId: owner,
      description: "x",
      price: 1000,
      billingRate: "daily" as const,
      status: "available" as const,
    };
    asset = (
      await prisma.asset.create({
        data: {
          ...listing,
          category: "equipment",
          name: `Gear ${run}`,
          quantity: 5,
        },
      })
    ).id;
    service = (
      await prisma.service.create({
        data: { ...listing, category: "entertainment", name: `Act ${run}` },
      })
    ).id;

    await gear("sameprice", 1050, {});
    await gear("declined", 1050, {
      status: "declined",
      appliedAt: null,
      proposedTotalAmount: 2100,
      priceDelta: 1050,
    });
    const raised = await gear(
      "raised",
      2100,
      { deltaPaymentIntentId: `pi_delta_raised_${run}` },
      { status: "completed", discountAmount: 100 },
    );
    await prisma.payout.create({
      data: {
        providerId: owner,
        sourceType: "event_asset_transaction",
        sourceId: raised.booking,
        allocationAmount: 2150,
        payoutAmount: 2150,
        status: "paid",
      },
    });
    await gear("unapplied", 1050, {
      appliedAt: null,
      proposedTotalAmount: 2100,
      priceDelta: 1050,
      deltaPaymentIntentId: `pi_delta_unapplied_${run}`,
    });
    await gear("notrefunded", 525, {});
    const lowered = await gear("lowered", 525, {
      deltaRefundId: `re_lowered_${run}`,
    });
    await prisma.refund.create({
      data: {
        assetBookingId: lowered.booking,
        amount: 525,
        status: "succeeded",
        providerReference: `re_lowered_${run}`,
      },
    });
    const over = await gear(
      "over",
      2100,
      { deltaPaymentIntentId: `pi_delta_over_${run}` },
      { status: "cancelled" },
    );
    await prisma.refund.create({
      data: { assetBookingId: over.booking, amount: 2200, status: "succeeded" },
    });

    const act = await prisma.serviceBooking.create({
      data: {
        serviceId: service,
        userId: citizen,
        scheduledDate: day(1),
        location: "Manila",
        totalAmount: 3150,
        status: "confirmed",
        paymentStatus: "paid",
      },
    });
    ids.guests = act.id;
    await prisma.bookingEditRequest.create({
      data: {
        serviceBookingId: act.id,
        requestedById: citizen,
        status: "approved",
        proposedGuestCount: 50,
        currentTotalAmount: 2100,
        proposedTotalAmount: 3150,
        priceDelta: 1050,
        appliedAt: day(1),
        expiresAt: day(3),
        deltaPaymentIntentId: `pi_delta_guests_${run}`,
      },
    });

    checks = await auditBookingChanges();
  });

  afterAll(async () => {
    await prisma.payout.deleteMany({ where: { providerId: owner } });
    await prisma.refund.deleteMany({
      where: { assetBooking: { userId: citizen } },
    });
    await prisma.payment.deleteMany({
      where: { assetBooking: { userId: citizen } },
    });
    await prisma.bookingEditRequest.deleteMany({
      where: { requestedById: citizen },
    });
    await prisma.assetBooking.deleteMany({ where: { userId: citizen } });
    await prisma.serviceBooking.deleteMany({ where: { userId: citizen } });
    await prisma.asset.deleteMany({ where: { ownerId: owner } });
    await prisma.service.deleteMany({ where: { ownerId: owner } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, citizen] } } });
    await prisma.$disconnect();
  });

  it("says nothing about a change that cost nothing or was never made", () => {
    expect(found("sameprice")).toEqual([]);
    expect(found("declined")).toEqual([]);
  });

  it("finds a repriced booking, its unrecorded payment and its payout", () => {
    expect(found("raised")).toEqual([
      "DIFFERENCE_PAID_NOT_RECORDED",
      "FEE_NOT_UPDATED",
      "PAYOUT_AFTER_CHANGE",
      "REPRICED",
    ]);
    expect(amount("DIFFERENCE_PAID_NOT_RECORDED", "raised")).toBe(1050);
    expect(amount("PAYOUT_AFTER_CHANGE", "raised")).toBe(2150);
    const repriced = checks.find((c) => c.code === "REPRICED")!;
    expect(
      repriced.rows.find((r) => r.bookingId === ids.raised)!.detail,
    ).toContain("discount of 100.00 was dropped");
  });

  it("finds a payment that may have been taken for a change never made", () => {
    expect(found("unapplied")).toEqual(["DIFFERENCE_MAYBE_PAID_NOT_APPLIED"]);
  });

  it("tells a reduction that was refunded from one that wasn't", () => {
    expect(found("lowered")).toEqual(["FEE_NOT_UPDATED", "REPRICED"]);
    expect(found("notrefunded")).toEqual([
      "FEE_NOT_UPDATED",
      "REDUCTION_NOT_REFUNDED",
      "REPRICED",
    ]);
    expect(amount("REDUCTION_NOT_REFUNDED", "notrefunded")).toBe(525);
  });

  it("finds refunds above what was paid, counting the unrecorded payment", () => {
    expect(found("over")).toContain("CANCELLED_AFTER_CHANGE");
    // Paid 1,050 + 1,050, refunded 2,200.
    expect(amount("REFUNDED_MORE_THAN_PAID", "over")).toBe(100);
    expect(found("lowered")).not.toContain("REFUNDED_MORE_THAN_PAID");
  });

  it("knows a guest count never changes a service's price", () => {
    expect(found("guests")).toEqual([
      "DIFFERENCE_PAID_NOT_RECORDED",
      "FEE_NOT_UPDATED",
      "GUESTS_REPRICED",
    ]);
  });

  it("runs where the database refuses to write", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await tx.user.update({
          where: { id: owner },
          data: { name: "changed" },
        });
      }),
    ).rejects.toThrow(/read-only/i);
  });
});
