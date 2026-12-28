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
import { prisma } from "../src/utils/prisma";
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
}));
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
      list: async () => ({ data: bank.transfers }),
      createReversal: async (
        transfer: string,
        a: { amount?: number; metadata?: { deductionId?: string } },
        o?: { idempotencyKey?: string },
      ) => {
        if (bank.refuses)
          throw Object.assign(new Error("no balance"), { statusCode: 400 });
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
        createAndFire(d: object): Promise<void>;
      }
    ).createAndFire({ providerId, sourceType, sourceId, amount: 1000 });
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
  });
  afterAll(async () => {
    await prisma.payoutDeduction.deleteMany({
      where: { sourceId: { startsWith: `ded-${run}-` } },
    });
    for (const id of [ready, waiting]) {
      await prisma.payoutHold.deleteMany({ where: { userId: only(id) } });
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
});
