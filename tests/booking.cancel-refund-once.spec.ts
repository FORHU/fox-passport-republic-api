import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma } from "@prisma/client";
import { refundRows } from "./helpers/refund-rows";

/**
 * api#670 (audit INT-05): a paid event booking is cancelled and refunded
 * once. The cancellation is claimed before any money moves, so a second
 * cancel at the same moment, or a check-in that completed the booking,
 * refunds nothing; and each Stripe refund carries an idempotency key.
 */

const m = vi.hoisted(() => ({
  bookingFind: vi.fn(),
  payments: vi.fn(),
  fullRefundDue: vi.fn(),
  stripeRefund: vi.fn(),
  findForCancellation: vi.fn(),
  cancel: vi.fn(),
  claim: vi.fn(),
  refunded: vi.fn(),
}));

vi.mock("stripe", () => ({
  default: class {
    refunds = { create: m.stripeRefund };
    paymentIntents = { cancel: vi.fn() };
  },
}));
vi.mock("../src/config", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  STRIPE_SECRET_KEY: "sk_test",
}));
vi.mock("../src/modules/payment/payable.repository", () => ({
  default: { chargedCurrency: async () => "PHP" },
}));
vi.mock("../src/utils/prisma", async () => {
  const { refundRows } = await import("./helpers/refund-rows");
  return {
    prisma: {
      booking: { findUnique: m.bookingFind },
      refund: { ...refundRows.table, findMany: m.refunded },
      // Never made smaller, and no change is open (api#851).
      bookingPriceLine: { findMany: async () => [] },
      bookingEditRequest: { findMany: async () => [] },
    },
  };
});
vi.mock("../src/modules/payment/payment.repository", () => ({
  default: {
    getBookingPayments: m.payments,
    lockPayments: vi.fn(),
    markRefundStatusFromRefunds: vi.fn(),
  },
}));
vi.mock("../src/modules/event-transaction/event-conflict.service", () => ({
  default: { fullRefundDue: m.fullRefundDue },
}));
vi.mock("../src/modules/booking/booking.repository", () => ({
  default: {
    findForCancellation: m.findForCancellation,
    markPaymentCancelled: vi.fn(),
    cancel: m.cancel,
    cancelAndFreeDates: m.cancel,
    claimPaidCancellation: m.claim,
  },
}));
vi.mock("../src/modules/event-request/event-request.service", () => ({
  default: { syncStatusFromBookings: vi.fn() },
}));
vi.mock("../src/modules/promotion/promotion.service", () => ({
  default: { releaseRedemption: vi.fn(async () => undefined) },
}));
vi.mock("../src/utils/emails/cancellation", () => ({
  sendBookingCancelledEmail: vi.fn(),
}));
vi.mock("../src/infrastructure/socket/invalidate", () => ({
  announceToUser: vi.fn(),
  announceToAdmins: vi.fn(),
}));

import { prisma } from "../src/utils/prisma";
import BookingSvc from "../src/modules/booking/booking.service";

const HOUR = 3_600_000;
/** 50% back from 72 hours out; the event is 100 hours away. */
const policy = {
  name: "Moderate",
  rules: [{ hoursBeforeEvent: 72, refundPercent: 50 }],
};
const booking = (hoursAway = 100) => ({
  id: "b1",
  userId: "citizen1",
  eventId: "e1",
  status: "confirmed",
  startAt: new Date(Date.now() + hoursAway * HOUR),
  user: { id: "citizen1", name: "Ada", email: null },
  event: {
    name: "Garden wedding",
    organizerId: "host1",
    templateId: null,
    template: { cancellationPolicy: policy },
    venueTransactions: [],
    serviceTransactions: [],
  },
});
const paid = [
  {
    id: "pay1",
    status: "paid",
    amount: new Prisma.Decimal(1000),
    providerReference: "pi_1",
  },
];

beforeEach(() => {
  Object.values(m).forEach((f) => f.mockReset());
  m.bookingFind.mockResolvedValue(booking());
  m.findForCancellation.mockResolvedValue(booking());
  m.payments.mockResolvedValue(paid);
  m.stripeRefund.mockResolvedValue({ id: "re_1", status: "succeeded" });
  refundRows.clear();
  m.cancel.mockResolvedValue({ id: "b1", status: "cancelled" });
  m.refunded.mockResolvedValue([]);
  vi.spyOn(
    BookingSvc as unknown as { recordForPackage: () => Promise<void> },
    "recordForPackage",
  ).mockResolvedValue();
  vi.spyOn(
    BookingSvc as unknown as { notifyBookingCancelled: () => void },
    "notifyBookingCancelled",
  ).mockReturnValue();
  vi.spyOn(
    BookingSvc as unknown as { notifyWaitlist: () => Promise<void> },
    "notifyWaitlist",
  ).mockResolvedValue();
});

describe("cancelling a paid event booking once (api#670)", () => {
  beforeEach(() => {
    m.fullRefundDue.mockResolvedValue(true);
    m.claim.mockImplementation(async (_id, inTx, heldInTx) => {
      await heldInTx?.(prisma);
      await inTx?.(prisma);
      return { id: "b1", status: "cancelled" };
    });
  });

  it("claims the cancellation before any refund", async () => {
    await BookingSvc.cancelWithRefunds("b1", "citizen1");

    expect(m.claim).toHaveBeenCalledWith(
      "b1",
      expect.any(Function),
      expect.any(Function),
    );
    expect(m.claim.mock.invocationCallOrder[0]).toBeLessThan(
      m.stripeRefund.mock.invocationCallOrder[0],
    );
  });

  it("refunds nothing when another cancel or a check-in got there first", async () => {
    m.claim.mockResolvedValue(null);

    await expect(
      BookingSvc.cancelWithRefunds("b1", "citizen1"),
    ).rejects.toMatchObject({ status: 409, code: "CANCEL_LOST" });
    expect(m.stripeRefund).not.toHaveBeenCalled();
    expect(refundRows.rows).toEqual([]);
  });

  it("gives each Stripe refund a key for this booking and payment", async () => {
    await BookingSvc.cancelWithRefunds("b1", "citizen1");

    expect(m.stripeRefund).toHaveBeenCalledWith(
      {
        payment_intent: "pi_1",
        amount: 100000,
        metadata: { refundId: "refund-1" },
      },
      { idempotencyKey: "booking-cancel-b1-pay1" },
    );
  });

  it("leaves a refund Stripe didn't answer to be sent again", async () => {
    m.stripeRefund.mockRejectedValue(new Error("socket hang up"));

    const out = await BookingSvc.cancelWithRefunds("b1", "citizen1");

    expect(out.refunds).toMatchObject([
      { status: "pending", lastError: "socket hang up", attempts: 1 },
    ]);
    expect(refundRows.rows[0].nextAttemptAt!.getTime()).toBeGreaterThan(
      Date.now(),
    );
  });

  it("returns the booking the claim cancelled", async () => {
    const out = await BookingSvc.cancelWithRefunds("b1", "citizen1");

    expect(out.booking).toEqual({ id: "b1", status: "cancelled" });
    expect(m.cancel).not.toHaveBeenCalled();
  });
});
