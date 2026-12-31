import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@prisma/client";
import { refundRows } from "./helpers/refund-rows";

/**
 * `refundInFull` is the one refund path for a customer who is not at fault -
 * a provider cancellation or a dispute ruled their way - so it pins the amount
 * and the record the admin refunds queue reads.
 */

const stripeRefund = vi.hoisted(() => vi.fn());
const payments = vi.hoisted(() => vi.fn(async (): Promise<unknown[]> => []));

vi.mock("stripe", () => ({
  default: class {
    refunds = { create: stripeRefund };
  },
}));

vi.mock("../src/utils/redis.util", () => ({
  default: { getClient: () => null },
}));

vi.mock("../src/modules/payment/payable.repository", () => ({
  default: { chargedCurrency: async () => "PHP" },
}));
vi.mock("../src/utils/prisma", async () => {
  const { refundRows } = await import("./helpers/refund-rows");
  const prisma = {
    $transaction: (work: (tx: unknown) => unknown) => work(prisma),
    refund: refundRows.table,
    payment: { findMany: payments },
    // Nothing to take off a payout.
    assetBooking: { findUnique: async () => null },
  };
  return { connectToPrisma: vi.fn(async () => {}), prisma };
});

import AssetBookingSvc from "../src/modules/asset-booking/asset-booking.service";

const paid = {
  id: "b1",
  paymentStatus: "paid",
  paymentTransactionId: "pi_123",
  totalAmount: new Prisma.Decimal("150.50"),
} as const;

beforeEach(() => {
  vi.clearAllMocks();
  refundRows.clear();
});

describe("AssetBookingSvc.refundInFull", () => {
  it("refunds the whole amount through Stripe and records it", async () => {
    stripeRefund.mockResolvedValue({ id: "re_1", status: "succeeded" });

    await AssetBookingSvc.refundInFull(paid as never, "why");

    expect(stripeRefund).toHaveBeenCalledWith(
      {
        payment_intent: "pi_123",
        amount: 15050,
        metadata: { refundId: "refund-1" },
      },
      { idempotencyKey: "refund-refund-1" },
    );
    expect(refundRows.rows).toMatchObject([
      {
        assetBookingId: "b1",
        providerReference: "re_1",
        status: "succeeded",
        reason: "why",
      },
    ]);
  });

  it("records a failed refund instead of throwing when Stripe refuses it for good", async () => {
    stripeRefund.mockRejectedValue(
      Object.assign(new Error("charge disputed"), {
        statusCode: 400,
        code: "charge_disputed",
      }),
    );

    await AssetBookingSvc.refundInFull(paid as never, "why");

    expect(refundRows.rows).toMatchObject([
      { assetBookingId: "b1", status: "failed", nextAttemptAt: null },
    ]);
  });

  it("refunds a paid change of a booking that was free (api#851)", async () => {
    payments.mockResolvedValueOnce([
      {
        id: "pay2",
        amount: new Prisma.Decimal(40),
        providerReference: "pi_change",
      },
    ]);
    stripeRefund.mockResolvedValue({ id: "re_2", status: "succeeded" });

    await AssetBookingSvc.refundInFull(
      {
        ...paid,
        paymentTransactionId: null,
        totalAmount: new Prisma.Decimal(40),
      } as never,
      "why",
    );

    expect(stripeRefund).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: "pi_change", amount: 4000 }),
      expect.anything(),
    );
  });

  it("does nothing for an unpaid booking", async () => {
    await AssetBookingSvc.refundInFull(
      { ...paid, paymentStatus: "pending" } as never,
      "why",
    );

    expect(stripeRefund).not.toHaveBeenCalled();
    expect(refundRows.rows).toEqual([]);
  });
});
