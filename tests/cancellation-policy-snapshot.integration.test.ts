import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  vi,
  beforeEach,
} from "vitest";
import { prisma } from "../src/utils/prisma";

/**
 * api#710: a Gear or Service booking keeps the cancellation policy the
 * customer agreed to. The listing moving to another policy, or that policy's
 * rules being edited, does not change the refund. A booking made before the
 * snapshot existed still reads the live policy, as it always did.
 *
 * Event bookings and their lines: event-payment-refunds-payouts.integration.test.ts.
 * Real database; Stripe is mocked. Deletes only what it creates.
 */

const refundsCreate = vi.hoisted(() =>
  vi.fn(async (args: { amount: number }) => ({
    id: `re_test_${Math.random().toString(36).slice(2)}`,
    status: "succeeded",
    amount: args.amount,
  })),
);
vi.mock("stripe", () => ({
  default: class {
    refunds = { create: refundsCreate };
    transfers = { createReversal: vi.fn() };
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const AssetBookingSvc = (
  await import("../src/modules/asset-booking/asset-booking.service")
).default;
const ServiceBookingSvc = (
  await import("../src/modules/service-booking/service-booking.service")
).default;
const AssetBookingRepo = (
  await import("../src/modules/asset-booking/asset-booking.repository")
).default;
const ServiceBookingRepo = (
  await import("../src/modules/service-booking/service-booking.repository")
).default;
const { itemPolicySnapshot } =
  await import("../src/modules/cancellation-policy/agreed-policy");

const runId = `pol710-${Date.now()}`;
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);

describe("a Gear or Service booking keeps its agreed cancellation policy (api#710)", () => {
  const userIds: string[] = [];
  const policyIds: string[] = [];
  let citizen = "";
  let owner = "";
  let half = "";
  let full = "";

  const user = async (tag: string) => {
    const u = await prisma.user.create({
      data: { email: `${tag}.${runId}@example.com`, name: tag },
    });
    userIds.push(u.id);
    return u.id;
  };
  const policy = async (refundPercent: number) => {
    const p = await prisma.cancellationPolicy.create({
      data: {
        name: `${refundPercent}% ${runId}`,
        rules: { create: [{ hoursBeforeEvent: 0, refundPercent }] },
      },
    });
    policyIds.push(p.id);
    return p.id;
  };
  const listing = {
    description: "d",
    price: 1000,
    billingRate: "daily" as const,
  };

  async function paidAssetBooking(assetId: string, snapshot: boolean) {
    const b = await AssetBookingRepo.create({
      assetId,
      userId: citizen,
      startDate: inDays(10),
      endDate: inDays(11),
      quantity: 1,
      fulfillmentType: "pickup",
      totalAmount: 1000,
      platformFeeAmount: 0,
      ...(snapshot && {
        cancellationPolicySnapshot: await itemPolicySnapshot("asset", assetId),
      }),
    });
    await prisma.assetBooking.update({
      where: { id: b.id },
      data: {
        status: "confirmed",
        paymentStatus: "paid",
        paymentTransactionId: `pi_test_${b.id}`,
      },
    });
    return b.id;
  }

  beforeAll(async () => {
    citizen = await user("citizen");
    owner = await user("owner");
    half = await policy(50);
    full = await policy(100);
  });

  beforeEach(() => {
    refundsCreate.mockClear();
  });

  afterAll(async () => {
    await prisma.refund.deleteMany({
      where: {
        OR: [
          { assetBooking: { userId: citizen } },
          { serviceBooking: { userId: citizen } },
        ],
      },
    });
    await prisma.assetBooking.deleteMany({ where: { userId: citizen } });
    await prisma.serviceBooking.deleteMany({ where: { userId: citizen } });
    await prisma.asset.deleteMany({ where: { ownerId: owner } });
    await prisma.service.deleteMany({ where: { ownerId: owner } });
    await prisma.cancellationPolicy.deleteMany({
      where: { id: { in: policyIds } },
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  // After the customer paid under 50%: the listing moves to 100%, and the old
  // policy's rule is edited to 0%.
  async function changePolicies(where: { asset?: string; service?: string }) {
    if (where.asset) {
      await prisma.asset.update({
        where: { id: where.asset },
        data: { cancellationPolicyId: full },
      });
    }
    if (where.service) {
      await prisma.service.update({
        where: { id: where.service },
        data: { cancellationPolicyId: full },
      });
    }
    await prisma.cancellationRule.updateMany({
      where: { policyId: half },
      data: { refundPercent: 0 },
    });
  }
  // Each test starts with the 50% policy as it was.
  beforeEach(async () => {
    await prisma.cancellationRule.updateMany({
      where: { policyId: half },
      data: { refundPercent: 50 },
    });
  });

  it("Gear: refunds the 50% agreed, whatever the policy says now", async () => {
    const asset = await prisma.asset.create({
      data: {
        ...listing,
        ownerId: owner,
        category: "audio",
        name: `Gear ${runId}`,
        cancellationPolicyId: half,
      },
    });
    const id = await paidAssetBooking(asset.id, true);
    const row = await prisma.assetBooking.findUniqueOrThrow({ where: { id } });
    expect(row.cancellationPolicySnapshot).toEqual({
      name: `50% ${runId}`,
      rules: [{ hoursBeforeEvent: 0, refundPercent: 50 }],
    });

    await changePolicies({ asset: asset.id });
    await AssetBookingSvc.cancelWithRefund(id, citizen);

    const refund = await prisma.refund.findFirstOrThrow({
      where: { assetBookingId: id },
    });
    expect(refund.amount.toNumber()).toBe(500);
    expect(refundsCreate).toHaveBeenCalledTimes(1);
    expect(refundsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 50000 }),
      expect.anything(),
    );
  });

  it("Service: refunds the 50% agreed, whatever the policy says now", async () => {
    const service = await prisma.service.create({
      data: {
        ...listing,
        ownerId: owner,
        category: "dj",
        name: `Service ${runId}`,
        status: "available",
        cancellationPolicyId: half,
      },
    });
    const b = await ServiceBookingRepo.create({
      serviceId: service.id,
      userId: citizen,
      scheduledDate: inDays(10),
      location: "Somewhere",
      totalAmount: 1000,
      platformFeeAmount: 0,
      cancellationPolicySnapshot: await itemPolicySnapshot(
        "service",
        service.id,
      ),
    });
    await prisma.serviceBooking.update({
      where: { id: b.id },
      data: {
        status: "confirmed",
        paymentStatus: "paid",
        paymentTransactionId: `pi_test_${b.id}`,
      },
    });

    await changePolicies({ service: service.id });
    await ServiceBookingSvc.cancelWithRefund(b.id, citizen);

    const refund = await prisma.refund.findFirstOrThrow({
      where: { serviceBookingId: b.id },
    });
    expect(refund.amount.toNumber()).toBe(500);

    expect(refundsCreate).toHaveBeenCalledTimes(1);
    expect(refundsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 50000 }),
      expect.anything(),
    );
  });

  it("a booking from before the snapshot still reads the live policy", async () => {
    const asset = await prisma.asset.create({
      data: {
        ...listing,
        ownerId: owner,
        category: "audio",
        name: `Old gear ${runId}`,
        cancellationPolicyId: half,
      },
    });
    const id = await paidAssetBooking(asset.id, false);

    await changePolicies({ asset: asset.id });
    await AssetBookingSvc.cancelWithRefund(id, citizen);

    // What was agreed was never recorded: today's policy (100%) applies.
    expect(refundsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 100000 }),
      expect.anything(),
    );
  });
});
