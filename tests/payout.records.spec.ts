import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import {
  PayoutFailureReason,
  PayoutSourceType,
  PayoutStatus,
} from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { only } from "./helpers/cleanup";

/**
 * What the books say after money moves (api#805, api#806, api#807), against a
 * real database with Stripe mocked. Deletes only what it creates.
 */

const createReversal = vi.hoisted(() => vi.fn());
vi.mock("stripe", () => ({
  default: class {
    transfers = {
      create: vi.fn(),
      list: vi.fn(),
      createReversal,
      listReversals: async () => ({ data: [] }),
    };
    paymentIntents = { retrieve: vi.fn(), cancel: vi.fn() };
  },
}));

const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;
const AdminSvc = (await import("../src/modules/admin/admin.service")).default;
const RefundSvc = (await import("../src/modules/refund/refund.service"))
  .default;

describe("payout and refund records", () => {
  const runId = Math.random().toString(36).substring(7);
  let provider = "";
  let n = 0;

  const make = (
    data: {
      status?: PayoutStatus;
      failureReason?: PayoutFailureReason;
      amount?: number;
    } = {},
  ) =>
    prisma.payout.create({
      data: {
        providerId: provider,
        sourceType: PayoutSourceType.event_asset_transaction,
        sourceId: `records-${runId}-${++n}`,
        allocationAmount: data.amount ?? 1000,
        payoutAmount: data.amount ?? 1000,
        status: data.status ?? PayoutStatus.paid,
        failureReason: data.failureReason,
        providerReference: `tr_${runId}_${n}`,
      },
    });
  const read = (id: string) =>
    prisma.payout.findUniqueOrThrow({ where: { id } });
  const totals = async () =>
    (await PayoutSvc.getPayoutsForProvider(provider)).totals;

  beforeAll(async () => {
    provider = (
      await prisma.user.create({
        data: {
          email: `records-${runId}@example.com`,
          name: "Records provider",
          password: "pw",
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.payout.deleteMany({ where: { providerId: only(provider) } });
    await prisma.auditLog.deleteMany({ where: { actorId: only(provider) } });
    await prisma.user.deleteMany({ where: { id: only(provider) } });
  });

  beforeEach(async () => {
    createReversal.mockReset();
    createReversal.mockResolvedValue({ id: "trr_1" });
    await prisma.payout.deleteMany({ where: { providerId: only(provider) } });
  });

  describe("reversals (api#806)", () => {
    it("records a partial reversal and takes it off the paid total", async () => {
      const p = await make();
      await PayoutSvc.reversePayoutForSource(p.sourceId, 300);

      expect((await read(p.id)).reversedAmount.toNumber()).toBe(300);
      expect((await totals()).paid).toBe(700);
    });

    it("records a full reversal and never asks for more than is left", async () => {
      const p = await make();
      await PayoutSvc.reversePayoutForSource(p.sourceId, 300);
      await PayoutSvc.reversePayoutForSource(p.sourceId, 5000);
      await PayoutSvc.reversePayoutForSource(p.sourceId, 5000);

      expect(createReversal).toHaveBeenCalledTimes(2);
      expect(createReversal.mock.calls[1][1]).toMatchObject({ amount: 70000 });
      expect((await read(p.id)).reversedAmount.toNumber()).toBe(1000);
      expect((await totals()).paid).toBe(0);
    });

    it("notes a refused reversal for admins, and not for the recipient", async () => {
      const p = await make();
      createReversal.mockRejectedValue(
        Object.assign(new Error("insufficient funds"), { statusCode: 400 }),
      );
      await PayoutSvc.reversePayoutForSource(p.sourceId, 300);

      const row = await read(p.id);
      expect(row.reversedAmount.toNumber()).toBe(0);
      expect(row.reversalError).toContain("insufficient funds");

      const admin = await PayoutSvc.listForAdmin({ page: 1, limit: 100 });
      expect(admin.payouts.map((x) => x.id)).toContain(p.id);
      const own = await PayoutSvc.getPayoutsForProvider(provider);
      expect(own.payouts[0]).not.toHaveProperty("reversalError");
    });
  });

  describe("the pending total (api#807)", () => {
    it("counts a payout waiting for Stripe setup, and no other failure", async () => {
      await make({ status: PayoutStatus.pending, amount: 100 });
      await make({
        status: PayoutStatus.failed,
        failureReason: PayoutFailureReason.not_onboarded,
        amount: 200,
      });
      await make({
        status: PayoutStatus.failed,
        failureReason: PayoutFailureReason.stripe_error,
        amount: 400,
      });
      await make({
        status: PayoutStatus.failed,
        failureReason: PayoutFailureReason.source_refunded,
        amount: 800,
      });

      expect(await totals()).toEqual({ paid: 0, pending: 300 });
    });
  });

  describe("resolving a failed refund by hand (api#805)", () => {
    const entries = (targetId: string) =>
      prisma.auditLog.findMany({
        where: { actorId: provider, action: "refund.resolve_manual", targetId },
      });

    it("records who resolved it and why", async () => {
      const id = `refund-ok-${runId}`;
      const spy = vi.spyOn(RefundSvc, "resolveManual").mockResolvedValue({
        id,
        bookingId: null,
        amount: { toString: () => "250" },
      } as never);
      try {
        await AdminSvc.resolveManualRefund(
          id,
          provider,
          "paid by bank",
          "a@x.test",
        );
      } finally {
        spy.mockRestore();
      }

      expect(await entries(id)).toMatchObject([
        {
          outcome: "allowed",
          actorEmail: "a@x.test",
          metadata: { notes: "paid by bank", amount: "250" },
        },
      ]);
    });

    it("records an attempt that failed", async () => {
      const id = `00000000-0000-4000-8000-${Date.now().toString().slice(-12).padStart(12, "0")}`;
      await expect(
        AdminSvc.resolveManualRefund(id, provider, "typo", "a@x.test"),
      ).rejects.toThrow("Refund not found");

      expect(await entries(id)).toMatchObject([
        {
          outcome: "refused",
          metadata: { notes: "typo", refusedBecause: "Refund not found" },
        },
      ]);
    });
  });
});
