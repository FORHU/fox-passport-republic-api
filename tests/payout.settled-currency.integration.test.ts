import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PayoutSourceType, PayoutStatus } from "@prisma/client";
import { prisma } from "../src/utils/prisma";

/**
 * A peso payment settles in dollars on our US account, and only dollars of it
 * can be transferred. Real database; Stripe refuses what the real one refuses.
 */
const bank = vi.hoisted(() => ({
  charge: { amount: 100_000, currency: "php" },
  settled: { amount: 1557, currency: "usd" } as object | null,
  chargeCanFund: true,
  down: false,
  transfers: [] as {
    id: string;
    amount: number;
    currency: string;
    source_transaction?: string;
    metadata: object;
  }[],
  reversals: [] as {
    id: string;
    amount: number;
    metadata?: { deductionId?: string };
  }[],
}));
vi.mock(
  "../src/modules/payout/payout-eligibility.repository",
  () => import("./helpers/payout-eligible"),
);
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { retrieve: vi.fn() };
    charges = {
      retrieve: async () => {
        if (bank.down) throw new Error("connect ETIMEDOUT");
        return { ...bank.charge, balance_transaction: bank.settled };
      },
    };
    transfers = {
      create: async (a: (typeof bank.transfers)[number]) => {
        const refuse = (message: string, param: string) =>
          Object.assign(new Error(message), {
            type: "StripeInvalidRequestError",
            statusCode: 400,
            param,
          });
        if (a.source_transaction && !bank.chargeCanFund)
          throw refuse("already used", "source_transaction");
        if (a.currency !== "usd")
          throw refuse("no balance in this currency", "currency");
        const t = { ...a, id: `tr_set_${Math.random()}` };
        bank.transfers.push(t);
        return t;
      },
      list: async () => ({ data: bank.transfers, has_more: false }),
      createReversal: async (_: string, a: { amount: number }) => {
        const r = { ...a, id: `trr_${Math.random()}` };
        bank.reversals.push(r);
        return r;
      },
      listReversals: () =>
        Object.assign(Promise.resolve({ data: bank.reversals }), {
          async *[Symbol.asyncIterator]() {
            yield* bank.reversals;
          },
        }),
    };
  },
}));
const { default: PayoutSvc } =
  await import("../src/modules/payout/payout.service");

describe("payouts of a payment that settled in another currency", () => {
  const run = Math.random().toString(36).slice(2, 9);
  const sourceType = PayoutSourceType.event_asset_transaction;
  let foxer = "";
  let n = 0;
  const make = async (payoutAmount: number) => {
    const p = await prisma.payout.create({
      data: {
        providerId: foxer,
        sourceType,
        sourceId: `set-${run}-${++n}`,
        allocationAmount: payoutAmount,
        payoutAmount,
        sourceChargeId: "ch_1",
        autoSend: true,
      },
    });
    await PayoutSvc.fireTransfer(p.id);
    return p;
  };
  const read = (id: string) =>
    prisma.payout.findUniqueOrThrow({ where: { id } });
  const refund = (p: { sourceId: string }, amount: number, key: string) =>
    PayoutSvc.reversePayoutForSource(p.sourceId, amount, {
      providerId: foxer,
      sourceType,
      key: `${p.sourceId}:${key}`,
    });

  beforeAll(async () => {
    foxer = (
      await prisma.user.create({
        data: {
          email: `set-${run}@example.com`,
          name: "F",
          password: "pw",
          stripeAccountId: `acct_set_${run}`,
          stripePayoutsEnabled: true,
        },
      })
    ).id;
  });
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("PAYOUTS_IN_SETTLED_CURRENCY", "1");
    Object.assign(bank, {
      charge: { amount: 100_000, currency: "php" },
      settled: { amount: 1557, currency: "usd" },
      chargeCanFund: true,
      down: false,
      transfers: [],
      reversals: [],
    });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.payoutDeduction.deleteMany({ where: { providerId: foxer } });
    await prisma.payout.deleteMany({ where: { providerId: foxer } });
    await prisma.user.delete({ where: { id: foxer } });
  });

  it("sends its part of what the payment settled at, rounded down", async () => {
    const p = await make(900);
    // 1557 x 0.9 = 1401.3 cents.
    expect(bank.transfers).toMatchObject([
      { amount: 1401, currency: "usd", source_transaction: "ch_1" },
    ]);
    const row = await read(p.id);
    expect(row).toMatchObject({
      status: PayoutStatus.paid,
      currency: "PHP",
      settledCurrency: "USD",
    });
    expect(row.payoutAmount.toFixed(2)).toBe("900.00");
    expect(row.settledAmount?.toFixed(2)).toBe("14.01");
  });

  it("never sends more than the payment settled at", async () => {
    for (const part of [333.33, 333.33, 333.34]) await make(part);
    expect(
      bank.transfers.reduce((all, t) => all + t.amount, 0),
    ).toBeLessThanOrEqual(1557);
  });

  it("keeps the rate when it has to come from the balance", async () => {
    bank.chargeCanFund = false;
    const p = await make(900);
    expect(bank.transfers).toHaveLength(1);
    expect(bank.transfers[0]).toMatchObject({ amount: 1401, currency: "usd" });
    expect(bank.transfers[0].source_transaction).toBeUndefined();
    expect((await read(p.id)).status).toBe(PayoutStatus.paid);
  });

  it("takes back the same part when it is refunded, and all of it at the end", async () => {
    const p = await make(900);
    await refund(p, 450, "a");
    expect(bank.reversals.map((r) => r.amount)).toEqual([700]);
    expect((await read(p.id)).reversedAmount.toFixed(2)).toBe("450.00");
    const whole = await make(1000);
    bank.reversals = [];
    await refund(whole, 1000, "all");
    expect(bank.reversals.map((r) => r.amount)).toEqual([1557]);
    expect((await read(whole.id)).reversedAmount.toFixed(2)).toBe("1000.00");
  });

  it("counts a reversal made in Stripe's dashboard in pesos", async () => {
    const p = await make(1000);
    bank.reversals = [{ id: `trr_out_${run}`, amount: 1557 }];
    const { providerReference } = await read(p.id);
    await PayoutSvc.recordOutsideReversals(providerReference!);
    await PayoutSvc.recordOutsideReversals(providerReference!);
    expect((await read(p.id)).reversedAmount.toFixed(2)).toBe("1000.00");
  });

  it.each([
    ["Stripe can't be reached", () => (bank.down = true)],
    ["the payment hasn't settled", () => (bank.settled = null)],
  ])("waits when %s, and is sent later", async (_, setup) => {
    setup();
    const p = await make(900);
    expect(bank.transfers).toHaveLength(0);
    expect((await read(p.id)).status).toBe(PayoutStatus.pending);
    Object.assign(bank, {
      down: false,
      settled: { amount: 1557, currency: "usd" },
    });
    await PayoutSvc.fireTransfer(p.id);
    expect((await read(p.id)).status).toBe(PayoutStatus.paid);
    expect(bank.transfers).toHaveLength(1);
  });

  it("changes nothing while it is switched off", async () => {
    vi.stubEnv("PAYOUTS_IN_SETTLED_CURRENCY", "");
    const p = await make(900);
    expect(bank.transfers).toHaveLength(0);
    expect(await read(p.id)).toMatchObject({
      status: PayoutStatus.failed,
      settledAmount: null,
    });
  });
});
