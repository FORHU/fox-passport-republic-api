import { afterEach, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import PayoutSvc from "../src/modules/payout/payout.service";
import { prisma } from "../src/utils/prisma";

afterEach(() => vi.restoreAllMocks());

const item = { serviceBookingId: "service-booking" };
const amount = new Prisma.Decimal(400);

function setup() {
  vi.spyOn(prisma.serviceBooking, "findUnique").mockResolvedValue({
    status: "completed",
  } as never);
  vi.spyOn(prisma.payout, "findFirst").mockResolvedValue({
    id: "supplier",
    payoutAmount: amount,
  } as never);
  return vi.spyOn(prisma.payout, "updateMany").mockResolvedValue({ count: 0 });
}

it("stops an unsent service payout when a direct refund succeeds", async () => {
  const update = setup().mockResolvedValueOnce({ count: 1 });
  // No refund came from a change that made the booking smaller (api#851).
  vi.spyOn(prisma.refund, "aggregate").mockImplementation(((args: {
    where: { editRequestId?: unknown };
  }) =>
    Promise.resolve({
      _sum: { amount: args.where.editRequestId ? null : amount },
    })) as never);
  await PayoutSvc.reconcileItemRefund(item);
  expect(prisma.refund.aggregate).toHaveBeenCalledWith({
    where: { ...item, status: "succeeded" },
    _sum: { amount: true },
  });
  expect(update).toHaveBeenCalledTimes(1);
  expect(update.mock.calls[0][0].data).toMatchObject({
    status: "failed",
    failureReason: "source_refunded",
  });
});

it("asks the provider for nothing back for a change made before the payout (api#851)", async () => {
  const update = setup();
  vi.spyOn(prisma.refund, "aggregate").mockResolvedValue({
    _sum: { amount },
  } as never);
  await PayoutSvc.reconcileItemRefund(item);
  expect(update).not.toHaveBeenCalled();
});

it("caps recovery at the amount transferred and preserves payment details", async () => {
  const update = setup();
  await PayoutSvc.reconcileItemRefund(item, new Prisma.Decimal(500));
  expect(update.mock.calls[1][0].where).toMatchObject({ status: "paid" });
  expect(update.mock.calls[1][0].data).toEqual({ itemRefundAmount: amount });
});

it("only writes a cumulative total greater than the one already recorded", async () => {
  const update = setup();
  await PayoutSvc.reconcileItemRefund(item, amount);
  await PayoutSvc.reconcileItemRefund(item, amount);
  for (const [args] of update.mock.calls) {
    expect(args.where?.OR).toEqual([
      { itemRefundAmount: null },
      { itemRefundAmount: { lt: amount } },
    ]);
  }
});
