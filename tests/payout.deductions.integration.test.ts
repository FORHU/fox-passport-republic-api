import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  PayoutFailureReason,
  PayoutSourceType,
  PayoutStatus,
  Prisma,
} from "@prisma/client";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { signTestSession } from "./helpers/test-session";
import { only } from "./helpers/cleanup";

/**
 * api#928 and api#929: a refund takes its amount off a payout, whatever state
 * the payout is in, and never the whole of it for a part. Real database, and a
 * Stripe that keeps count of what it sent and took back.
 */
const bank = vi.hoisted(() => ({
  transfers: [] as {
    id: string;
    amount: number;
    metadata: { payoutId: string };
  }[],
  reversals: [] as {
    transfer: string;
    amount: number;
    key?: string;
    metadata?: { deductionId?: string };
  }[],
  /** Runs while a transfer is on its way. */
  sending: null as (() => Promise<void>) | null,
  /** Stripe does it, but the answer is lost. */
  lost: false,
  refuses: false,
  /** Why it refuses; a short balance passes by itself. */
  why: undefined as string | undefined,
  /** Listing transfers fails. */
  blind: false,
}));
vi.mock(
  "../src/modules/payout/payout-eligibility.repository",
  () => import("./helpers/payout-eligible"),
);
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { retrieve: vi.fn(), cancel: vi.fn() };
    transfers = {
      create: async (a: { amount: number; metadata: { payoutId: string } }) => {
        const t = { id: `tr_ded_${Math.random()}`, ...a };
        bank.transfers.push(t);
        await bank.sending?.();
        return t;
      },
      list: async () => {
        if (bank.blind) throw new Error("no answer");
        return { data: bank.transfers };
      },
      createReversal: async (
        transfer: string,
        a: { amount?: number; metadata?: { deductionId?: string } },
        o?: { idempotencyKey?: string },
      ) => {
        if (bank.refuses)
          throw Object.assign(new Error("no balance"), {
            statusCode: 400,
            code: bank.why,
          });
        const t = bank.transfers.find((x) => x.id === transfer)!;
        if (!bank.reversals.some((r) => r.key === o?.idempotencyKey)) {
          bank.reversals.push({
            transfer,
            amount: a.amount ?? t.amount,
            key: o?.idempotencyKey,
            metadata: a.metadata,
          });
        }
        if (bank.lost) throw new Error("socket hang up");
        return {};
      },
      listReversals: async (transfer: string) => ({
        data: bank.reversals.filter((r) => r.transfer === transfer),
      }),
    };
  },
}));

const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;
const SupplierBalanceSvc = (
  await import("../src/modules/payout/supplier-balance.service")
).default;
const app = (await import("../src/app")).default;
const Deductions = (
  await import("../src/modules/payout/payout-deduction.repository")
).default;

describe("refunds taken off payouts (api#928, api#929)", () => {
  const run = Math.random().toString(36).slice(2, 9);
  const sourceType = PayoutSourceType.event_asset_transaction;
  let ready = "";
  let waiting = "";
  let n = 0;

  const person = async (stripe: boolean) =>
    (
      await prisma.user.create({
        data: {
          email: `ded-${run}-${stripe}@example.com`,
          name: "Foxer",
          password: "pw",
          ...(stripe && {
            stripeAccountId: `acct_ded_${run}`,
            stripePayoutsEnabled: true,
          }),
        },
      })
    ).id;
  const source = () => `ded-${run}-${++n}`;
  const make = (
    sourceId: string,
    data: Partial<Prisma.PayoutUncheckedCreateInput> = {},
  ) =>
    prisma.payout.create({
      data: {
        providerId: ready,
        sourceType,
        sourceId,
        allocationAmount: 1000,
        payoutAmount: 1000,
        status: PayoutStatus.pending,
        ...data,
      },
    });
  const pay = (sourceId: string, providerId = ready) =>
    (
      PayoutSvc as unknown as {
        payTogether(d: object[], of: object): Promise<void>;
      }
    ).payTogether([{ providerId, sourceType, sourceId, amount: 1000 }], {
      kind: "event",
      id: sourceId,
    });
  const refund = (
    sourceId: string,
    amount: number,
    key: string,
    providerId = ready,
  ) =>
    PayoutSvc.reversePayoutForSource(sourceId, amount, {
      providerId,
      sourceType,
      key: `${sourceId}:${key}`,
    });
  const read = (sourceId: string) =>
    prisma.payout.findFirstOrThrow({ where: { sourceId } });
  /** What the Foxer has in the end, by Stripe's own count. */
  const received = () =>
    (bank.transfers.reduce((s, t) => s + t.amount, 0) -
      bank.reversals.reduce((s, r) => s + r.amount, 0)) /
    100;

  beforeAll(async () => {
    ready = await person(true);
    waiting = await person(false);
  });
  beforeEach(() => {
    bank.transfers.length = 0;
    bank.reversals.length = 0;
    bank.sending = null;
    bank.lost = false;
    bank.refuses = false;
    bank.why = undefined;
    bank.blind = false;
  });
  afterAll(async () => {
    await prisma.payoutDeduction.deleteMany({
      where: { sourceId: { startsWith: `ded-${run}-` } },
    });
    for (const id of [ready, waiting]) {
      await prisma.payoutHold.deleteMany({ where: { userId: only(id) } });
      await prisma.auditLog.deleteMany({ where: { actorId: only(id) } });
      await prisma.payout.deleteMany({ where: { providerId: only(id) } });
      await prisma.user.deleteMany({ where: { id: only(id) } });
    }
  });

  it.each([
    ["waiting to be sent", PayoutStatus.pending, null],
    [
      "waiting for Stripe setup",
      PayoutStatus.failed,
      PayoutFailureReason.not_onboarded,
    ],
    [
      "refused by Stripe",
      PayoutStatus.failed,
      PayoutFailureReason.stripe_error,
    ],
  ])(
    "lowers a payout %s, and voids it only at zero",
    async (_, status, why) => {
      const id = source();
      await make(id, { status, failureReason: why });

      await refund(id, 300, "a");
      await refund(id, 200.5, "b");
      const after = await read(id);
      expect(after).toMatchObject({ status, failureReason: why });
      expect(after.payoutAmount.toNumber()).toBe(499.5);
      expect(after.allocationAmount.toNumber()).toBe(1000);

      await refund(id, 499.5, "c");
      expect(await read(id)).toMatchObject({
        status: "failed",
        failureReason: "source_refunded",
      });
      expect(bank.transfers).toHaveLength(0);
    },
  );

  it("takes the same refund off once, however often it is reported", async () => {
    const id = source();
    await make(id);
    await Promise.all([1, 2, 3].map(() => refund(id, 300, "same")));
    expect((await read(id)).payoutAmount.toNumber()).toBe(700);
  });

  it("remembers a refund made before the payout exists", async () => {
    const id = source();
    await refund(id, 300, "early");
    await pay(id);
    await pay(id);

    expect(received()).toBe(700);
    expect(await read(id)).toMatchObject({ status: "paid" });
  });

  it("never sends a payout refunded in full before it exists", async () => {
    const id = source();
    await refund(id, 1000, "early");
    await pay(id);

    expect(bank.transfers).toHaveLength(0);
    expect((await read(id)).failureReason).toBe("source_refunded");
  });

  it("takes back the difference when the transfer was already on its way", async () => {
    const id = source();
    bank.sending = () => refund(id, 300, "mid-air");
    await pay(id);

    const p = await read(id);
    expect(p.status).toBe("paid");
    expect(p.payoutAmount.toNumber()).toBe(1000);
    expect(p.reversedAmount.toNumber()).toBe(300);
    expect(received()).toBe(700);
  });

  it("takes back all of a transfer on its way when all was refunded", async () => {
    const id = source();
    bank.sending = () => refund(id, 1000, "mid-air");
    await pay(id);

    expect((await read(id)).failureReason).toBe("source_refunded");
    expect(received()).toBe(0);
  });

  it("reverses each part of a paid payout, up to what was sent", async () => {
    const id = source();
    await pay(id);
    await refund(id, 300, "a");
    await refund(id, 200, "b");
    expect(received()).toBe(500);

    await refund(id, 900, "c");
    expect(received()).toBe(0);
    expect((await read(id)).reversedAmount.toNumber()).toBe(1000);
  });

  it("holds equal refund deductions for admin review after an ambiguous dashboard reversal", async () => {
    const id = source();
    await pay(id);
    const payout = await prisma.payout.findFirstOrThrow({
      where: { sourceId: id, providerId: ready },
    });
    const transfer = bank.transfers.find(
      (item) => item.metadata.payoutId === payout.id,
    )!;
    const refundRows = await Promise.all(
      ["a", "b"].map((suffix) =>
        prisma.refund.create({
          data: {
            amount: 400,
            status: "succeeded",
            providerReference: `re_ambiguous_${run}_${id}_${suffix}`,
          },
        }),
      ),
    );
    let laterRefund: { id: string } | undefined;
    try {
      await Deductions.record(
        refundRows.map((row) => ({
          key: `refund:${row.id}:supplier`,
          refundId: row.id,
          providerId: ready,
          sourceType,
          sourceId: id,
          amount: new Prisma.Decimal(400),
        })),
      );
      bank.reversals.push({
        transfer: transfer.id,
        amount: 40000,
        metadata: {},
      });
      await Deductions.reversedOutside(
        payout.id,
        `trr_ambiguous_${run}_${id}`,
        new Prisma.Decimal(400),
      );
      laterRefund = await prisma.refund.create({
        data: {
          amount: 400,
          status: "succeeded",
          providerReference: `re_ambiguous_${run}_${id}_later`,
        },
      });
      await Deductions.record([
        {
          key: `refund:${laterRefund.id}:supplier`,
          refundId: laterRefund.id,
          providerId: ready,
          sourceType,
          sourceId: id,
          amount: new Prisma.Decimal(400),
        },
      ]);
      await PayoutSvc.settleDeductions({
        providerId: ready,
        sourceType,
        sourceId: id,
      });

      const current = await read(id);
      expect(received()).toBe(600);
      expect(current.reversedAmount.toNumber()).toBe(400);
      expect(current.reversalError).toContain("admin review required");
      expect(
        await prisma.payoutDeduction.count({
          where: {
            refundId: {
              in: [...refundRows.map((row) => row.id), laterRefund.id],
            },
            refusedNote: null,
          },
        }),
      ).toBe(0);
      expect(
        await prisma.payoutDeduction.count({
          where: { refundId: laterRefund.id, refusedNote: { not: null } },
        }),
      ).toBe(1);
    } finally {
      await prisma.refund.deleteMany({
        where: {
          id: {
            in: [
              ...refundRows.map((row) => row.id),
              ...(laterRefund ? [laterRefund.id] : []),
            ],
          },
        },
      });
    }
  });

  it("finds a reversal whose answer was lost and doesn't make it again", async () => {
    const id = source();
    await pay(id);
    bank.lost = true;
    await refund(id, 300, "lost");
    expect((await read(id)).reversalError).toContain("tried again");
    bank.lost = false;
    // A day later Stripe no longer knows the key.
    bank.reversals.forEach((r) => (r.key = "forgotten"));

    await PayoutSvc.settleOpenDeductions(1000);
    await PayoutSvc.settleOpenDeductions(1000);

    const p = await read(id);
    expect(received()).toBe(700);
    expect(p.reversedAmount.toNumber()).toBe(300);
    expect(p.reversalError).toBeNull();
  });

  it("finishes what a database error interrupted after Stripe reversed it", async () => {
    const id = source();
    await pay(id);
    const down = vi
      .spyOn(Deductions, "reversed")
      .mockRejectedValueOnce(new Error("connection lost"));
    await expect(refund(id, 300, "x")).rejects.toThrow("connection lost");
    down.mockRestore();
    await PayoutSvc.settleOpenDeductions(1000);

    expect(received()).toBe(700);
    expect((await read(id)).reversedAmount.toNumber()).toBe(300);
  });

  it("leaves a reversal Stripe refused to an admin", async () => {
    const id = source();
    await pay(id);
    bank.refuses = true;
    await refund(id, 300, "refused");
    bank.refuses = false;
    await PayoutSvc.settleOpenDeductions(1000);

    const p = await read(id);
    expect(p.reversalError).toContain("reconcile it in Stripe");
    expect(p.reversedAmount.toNumber()).toBe(0);
    expect(received()).toBe(1000);
  });

  it("keeps a refused reversal in front of the admin after a later one works", async () => {
    const id = source();
    await pay(id);
    bank.refuses = true;
    await refund(id, 300, "refused");
    bank.refuses = false;
    await refund(id, 200, "fine");

    const p = await read(id);
    expect(p.reversedAmount.toNumber()).toBe(200);
    expect(p.reversalError).toContain("Reversing 300");
  });

  describe("what a Supplier still holds (D21)", () => {
    const balance = async () => {
      const { balances } = await SupplierBalanceSvc.list(1, 100);
      return balances.find((b) => b.supplier.id === ready);
    };
    const of = async (id: string) =>
      (await balance())?.payouts.find((p) => p.sourceId === id);

    it("counts what Stripe refused, and nothing that came back", async () => {
      const id = source();
      await pay(id);
      await refund(id, 200, "fine");
      expect(await of(id)).toBeUndefined();

      const before = Number((await balance())?.owed ?? 0);
      bank.refuses = true;
      await refund(id, 300, "refused");
      bank.refuses = false;
      expect(await of(id)).toMatchObject({
        paid: "1000.00",
        returned: "200.00",
        owed: "300.00",
        pending: "0.00",
        notes: [expect.stringContaining("Reversing 300")],
      });
      const now = (await balance())!;
      expect(Number(now.owed)).toBe(before + 300);

      // Reported again, and swept: still owed once.
      await refund(id, 300, "refused");
      await PayoutSvc.settleOpenDeductions(1000);
      expect((await of(id))!.owed).toBe("300.00");
    });

    it("is paid off by a reversal made in Stripe afterwards, not by one before", async () => {
      const id = source();
      await pay(id);
      const payout = await read(id);
      await Deductions.reversedOutside(
        payout.id,
        `trr_before_${id}`,
        new Prisma.Decimal(50),
      );
      bank.refuses = true;
      await refund(id, 300, "refused");
      bank.refuses = false;
      expect((await of(id))!.owed).toBe("300.00");

      await Deductions.reversedOutside(
        payout.id,
        `trr_part_${id}`,
        new Prisma.Decimal(100),
      );
      expect((await of(id))!.owed).toBe("200.00");
      await Deductions.reversedOutside(
        payout.id,
        `trr_rest_${id}`,
        new Prisma.Decimal(200),
      );
      expect(await of(id)).toBeUndefined();
    });

    it("keeps apart what is still being tried", async () => {
      const id = source();
      await pay(id);
      bank.refuses = true;
      bank.why = "balance_insufficient";
      await refund(id, 300, "short");
      expect(await of(id)).toMatchObject({ owed: "0.00", pending: "300.00" });
      bank.refuses = false;
      await PayoutSvc.settleOpenDeductions(1000);
      expect(await of(id)).toBeUndefined();
    });

    it("is for admins only", async () => {
      const get = (systemRole: "user" | "admin") =>
        request(app)
          .get("/api/v1/admin/supplier-balances")
          .set(
            "Authorization",
            `Bearer ${signTestSession({ userId: ready, email: "a@example.com", systemRole, roleType: [] })}`,
          );
      expect((await get("user")).status).toBe(403);
      const seen = await get("admin");
      expect(seen.status).toBe(200);
      expect(seen.body.pagination.total).toBeGreaterThan(0);
    });
  });

  it("tries again a reversal refused for a short balance, under a new key", async () => {
    const id = source();
    await pay(id);
    bank.refuses = true;
    bank.why = "balance_insufficient";
    await refund(id, 300, "short");
    expect((await read(id)).reversalError).toContain("tried again");
    bank.refuses = false;
    await PayoutSvc.settleOpenDeductions(1000);

    expect(received()).toBe(700);
    expect((await read(id)).reversalError).toBeNull();
    expect(bank.reversals[0].key).toMatch(/:1$/);
  });

  it("looks again for a transfer it couldn't ask about when the payout was voided", async () => {
    const id = source();
    const p = await make(id, { transferAttempts: 1 });
    bank.transfers.push({
      id: `tr_unrecorded_${id}`,
      amount: 100000,
      metadata: { payoutId: p.id },
    });
    bank.blind = true;
    await refund(id, 1000, "all");
    expect((await read(id)).failureReason).toBe("source_refunded");
    expect(received()).toBe(1000);
    bank.blind = false;
    await PayoutSvc.settleOpenDeductions(1000);

    expect(received()).toBe(0);
  });

  it("isn't revived by an admin's retry that read it before the refund", async () => {
    const id = source();
    const p = await make(id, {
      status: PayoutStatus.failed,
      failureReason: PayoutFailureReason.stripe_error,
    });
    const update = prisma.payout.updateMany.bind(prisma.payout);
    const between = vi
      .spyOn(prisma.payout, "updateMany")
      .mockImplementationOnce((async (args: never) => {
        await refund(id, 1000, "all");
        return update(args);
      }) as never);
    await PayoutSvc.retryPayout(p.id, {
      userId: ready,
      email: "a@example.com",
    } as never);
    between.mockRestore();

    expect(bank.transfers).toHaveLength(0);
    expect((await read(id)).failureReason).toBe("source_refunded");
  });

  it("reverses whole units of a currency without cents, up to all of it", async () => {
    const id = source();
    await make(id, {
      status: PayoutStatus.paid,
      currency: "JPY",
      payoutAmount: 101,
      providerReference: `tr_yen_${id}`,
    });
    bank.transfers.push({
      id: `tr_yen_${id}`,
      amount: 101,
      metadata: { payoutId: "" },
    });
    await refund(id, 0.4, "tiny");
    for (const k of ["a", "b", "c"]) await refund(id, 33.5, k);

    expect(bank.reversals.map((r) => r.amount)).toEqual([34, 34, 33]);
    const p = await read(id);
    expect(p.reversedAmount.toNumber()).toBe(101);
    expect(p.reversalError).toBeNull();
  });

  it("takes off what a stopped process recorded before an admin sends it", async () => {
    const id = source();
    const p = await make(id);
    await Deductions.record([
      {
        key: `${id}:crashed`,
        providerId: ready,
        sourceType,
        sourceId: id,
        amount: new Prisma.Decimal(300),
      },
    ]);
    await PayoutSvc.fireTransfer(p.id);
    expect(received()).toBe(700);
  });

  it("lowers a payout on hold and keeps it held", async () => {
    const id = source();
    await make(id, { providerId: waiting });
    const hold = await prisma.payoutHold.create({
      data: { userId: waiting, reason: "checking", placedById: ready },
    });
    await refund(id, 300, "held", waiting);
    expect(await read(id)).toMatchObject({ status: "pending" });
    expect((await read(id)).payoutAmount.toNumber()).toBe(700);
    await prisma.payoutHold.delete({ where: { id: hold.id } });
  });

  it("ends right however refunds and the payout meet", async () => {
    const ids = Array.from({ length: 12 }, source);
    await Promise.all(
      ids.flatMap((id) => [
        pay(id),
        refund(id, 250, "one"),
        refund(id, 150, "two"),
      ]),
    );
    await PayoutSvc.settleOpenDeductions(1000);

    for (const id of ids) {
      const p = await read(id);
      expect(p.payoutAmount.sub(p.reversedAmount).toNumber()).toBe(600);
    }
    expect(received()).toBe(600 * ids.length);
  });

  /**
   * api#937: an investor's share is of what is left after refunds. A venue
   * line of 1,000 with a 20% investor pays the owner 800 and the investor 200.
   */
  describe("shared with investors", () => {
    const venue = PayoutSourceType.event_venue_transaction;
    const share = PayoutSourceType.investor_revenue_share;
    const extra: string[] = [];
    let investor = "";
    let second = "";

    const backer = async (stripe = true) => {
      const { id } = await prisma.user.create({
        data: {
          email: `ded-${run}-backer-${extra.length}@example.com`,
          name: "Investor",
          password: "pw",
          ...(stripe && {
            stripeAccountId: `acct_ded_${run}_${extra.length}`,
            stripePayoutsEnabled: true,
          }),
        },
      });
      extra.push(id);
      return id;
    };
    const payAll = (
      sourceId: string,
      owner: number,
      cuts: [string, number][],
      ownerType: PayoutSourceType = venue,
    ) =>
      (
        PayoutSvc as unknown as {
          payTogether(o: object[], of: object): Promise<void>;
        }
      ).payTogether(
        [
          { providerId: ready, sourceType: ownerType, sourceId, amount: owner },
          ...cuts.map(([providerId, amount]) => ({
            providerId,
            sourceType: share,
            sourceId,
            amount,
          })),
        ],
        { kind: "event", id: "none" },
      );
    const refundOwner = (sourceId: string, amount: number, key: string) =>
      PayoutSvc.reversePayoutForSource(sourceId, amount, {
        providerId: ready,
        sourceType: venue,
        key: `${sourceId}:${key}`,
      });
    /** What one recipient is left with, by the ledger. */
    const net = async (sourceId: string, providerId: string) => {
      const p = await prisma.payout.findFirstOrThrow({
        where: { sourceId, providerId },
      });
      return p.failureReason === "source_refunded"
        ? 0
        : p.payoutAmount.sub(p.reversedAmount).toNumber();
    };

    beforeAll(async () => {
      investor = await backer();
      second = await backer();
    });
    afterAll(async () => {
      await prisma.payout.deleteMany({ where: { providerId: only(...extra) } });
      await prisma.user.deleteMany({ where: { id: only(...extra) } });
    });

    it.each([
      ["before the payouts exist", "before"],
      ["after they were sent", "after"],
    ])("shares a refund made %s", async (_, when) => {
      const id = source();
      if (when === "before") await refundOwner(id, 500, "half");
      await payAll(id, 800, [[investor, 200]]);
      if (when === "after") await refundOwner(id, 500, "half");

      expect(await net(id, ready)).toBe(400);
      expect(await net(id, investor)).toBe(100);
      expect(received()).toBe(500);
    });

    it("shares a refund made while the transfers are on their way", async () => {
      const id = source();
      let once = false;
      bank.sending = async () => {
        if (once) return;
        once = true;
        await refundOwner(id, 500, "mid-air");
      };
      await payAll(id, 800, [[investor, 200]]);
      await PayoutSvc.settleOpenDeductions(1000);

      expect(await net(id, ready)).toBe(400);
      expect(await net(id, investor)).toBe(100);
      expect(received()).toBe(500);
    });

    it("shares each refund once, however often it is reported", async () => {
      const id = source();
      await payAll(id, 800, [[investor, 200]]);
      await Promise.all([1, 2, 3].map(() => refundOwner(id, 200, "same")));
      await refundOwner(id, 200, "same");
      await refundOwner(id, 300, "other");
      await PayoutSvc.settleOpenDeductions(1000);

      expect(await net(id, ready)).toBe(400);
      expect(await net(id, investor)).toBe(100);
      expect(received()).toBe(500);
    });

    it("splits between several investors to the cent and never below zero", async () => {
      const id = source();
      await payAll(id, 333.34, [
        [investor, 333.33],
        [second, 333.33],
      ]);
      await refundOwner(id, 100, "a");
      const left = await Promise.all(
        [ready, investor, second].map((p) => net(id, p)),
      );
      expect(left.reduce((s, n) => s + n * 100, 0)).toBeCloseTo(90000, 5);
      expect(Math.max(...left) - Math.min(...left)).toBeLessThan(0.02);

      await refundOwner(id, 5000, "more than all");
      expect(received()).toBe(0);
    });

    it("takes it off the investor when they get all of it", async () => {
      const id = source();
      await payAll(id, 0, [[investor, 1000]]);
      await refundOwner(id, 300, "part");

      expect(await net(id, investor)).toBe(700);
      expect(
        await prisma.payoutDeduction.count({
          where: { sourceId: id, settledAt: null },
        }),
      ).toBe(0);
    });

    it("finds a refund of an investor's money that a stopped process left open", async () => {
      const id = source();
      await payAll(id, 0, [[investor, 1000]]);
      await Deductions.record([
        {
          key: `${id}:crashed`,
          providerId: ready,
          sourceType: venue,
          sourceId: id,
          amount: new Prisma.Decimal(300),
        },
      ]);
      await PayoutSvc.settleOpenDeductions(1000);
      expect(await net(id, investor)).toBe(700);
    });

    it("lowers the share of an investor whose Stripe account isn't ready", async () => {
      const id = source();
      const late = await backer(false);
      await payAll(id, 800, [[late, 200]]);
      await refundOwner(id, 500, "half");

      const p = await prisma.payout.findFirstOrThrow({
        where: { sourceId: id, providerId: late },
      });
      expect(p).toMatchObject({
        status: "failed",
        failureReason: "not_onboarded",
      });
      expect(p.payoutAmount.toNumber()).toBe(100);
      expect(p.allocationAmount.toNumber()).toBe(200);
      expect(received()).toBe(400);
    });

    it("doesn't share again what was taken off before", async () => {
      const id = source();
      await prisma.payoutDeduction.create({
        data: {
          key: `${id}:old`,
          providerId: ready,
          sourceType: venue,
          sourceId: id,
          amount: 500,
          settledAt: new Date(),
        },
      });
      await payAll(id, 800, [[investor, 200]]);
      await refundOwner(id, 100, "new");

      expect(await net(id, ready)).toBe(720);
      expect(await net(id, investor)).toBe(180);
    });

    it("leaves gear and service refunds to their Supplier", async () => {
      const id = source();
      await payAll(id, 800, [[investor, 200]], sourceType);
      await refund(id, 100, "gear");

      expect(await net(id, ready)).toBe(700);
      expect(await net(id, investor)).toBe(200);
    });

    it("ends right however refunds and the payouts meet", async () => {
      const ids = Array.from({ length: 8 }, source);
      await Promise.all(
        ids.flatMap((id) => [
          payAll(id, 800, [[investor, 200]]),
          refundOwner(id, 250, "one"),
          refundOwner(id, 150, "two"),
          payAll(id, 800, [[investor, 200]]),
        ]),
      );
      await PayoutSvc.settleOpenDeductions(1000);

      for (const id of ids) {
        expect(await net(id, ready)).toBe(480);
        expect(await net(id, investor)).toBe(120);
      }
      expect(received()).toBe(600 * ids.length);
    });
  });
});
