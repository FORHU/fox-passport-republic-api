import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PayoutSourceType, PayoutStatus, Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { only } from "./helpers/cleanup";

/**
 * api#934: a payout is transferred once, whatever happens to the request, the
 * answer or the process. Real database, and a Stripe that remembers keys, lists
 * only transfers it has made, and can lose an answer.
 */
type Sent = {
  id: string;
  amount: number;
  amount_reversed: number;
  destination: string;
  key: string;
  body: string;
  metadata: { payoutId: string };
};
const bank = vi.hoisted(() => ({
  transfers: [] as Sent[],
  reversals: [] as string[],
  asked: [] as string[],
  /** Runs before Stripe has made the transfer. */
  before: null as ((n: number) => Promise<void>) | null,
  /** Runs once it is made, before its answer. */
  after: null as (() => Promise<void>) | null,
  /** Stripe makes it, and the answer is lost. */
  lost: false,
  /** The request never reaches Stripe. */
  down: false,
  refuse: null as object | null,
  blind: false,
  reversalDown: false,
}));
vi.mock(
  "../src/modules/payout/payout-eligibility.repository",
  () => import("./helpers/payout-eligible"),
);
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { retrieve: vi.fn(), cancel: vi.fn() };
    transfers = {
      create: async (
        a: Omit<Sent, "id" | "key" | "body" | "amount_reversed">,
        o: { idempotencyKey: string },
      ) => {
        bank.asked.push(o.idempotencyKey);
        await bank.before?.(bank.asked.length);
        if (bank.down) throw new Error("connect ETIMEDOUT");
        if (bank.refuse) throw Object.assign(new Error("refused"), bank.refuse);
        const body = JSON.stringify(a);
        const known = bank.transfers.find((t) => t.key === o.idempotencyKey);
        if (known && known.body !== body) {
          throw Object.assign(new Error("Keys for idempotent requests…"), {
            statusCode: 400,
            type: "StripeIdempotencyError",
          });
        }
        const t = known ?? {
          ...a,
          id: `tr_one_${Math.random()}`,
          key: o.idempotencyKey,
          amount_reversed: 0,
          body,
        };
        if (!known) bank.transfers.push(t);
        await bank.after?.();
        if (bank.lost) throw new Error("socket hang up");
        return t;
      },
      list: async (q: { destination?: string }) => {
        if (bank.blind) throw new Error("no answer");
        return {
          data: bank.transfers.filter(
            (t) => !q.destination || t.destination === q.destination,
          ),
          has_more: false,
        };
      },
      createReversal: async (id: string) => {
        if (bank.reversalDown) throw new Error("socket hang up");
        const t = bank.transfers.find((x) => x.id === id)!;
        t.amount_reversed = t.amount;
        bank.reversals.push(id);
        return {};
      },
      listReversals: async () => ({ data: [] }),
    };
  },
}));

const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;

describe("a payout is transferred once (api#934)", () => {
  const run = Math.random().toString(36).slice(2, 9);
  const sourceType = PayoutSourceType.event_asset_transaction;
  let foxer = "";
  let n = 0;
  const admin = () => ({ userId: foxer, email: "a@example.com" }) as never;

  const make = (data: Partial<Prisma.PayoutUncheckedCreateInput> = {}) =>
    prisma.payout.create({
      data: {
        providerId: foxer,
        sourceType,
        sourceId: `one-${run}-${++n}`,
        allocationAmount: 1000,
        payoutAmount: 1000,
        status: PayoutStatus.pending,
        autoSend: true,
        ...data,
      },
    });
  const read = (id: string) =>
    prisma.payout.findUniqueOrThrow({
      where: { id },
      include: { sends: { orderBy: { createdAt: "asc" } } },
    });
  /** The sweep, ten minutes later. */
  const later = async (id: string) => {
    const past = new Date(Date.now() - 1000);
    await prisma.payoutSend.updateMany({
      where: { payoutId: id, outcome: null },
      data: { leaseUntil: past },
    });
    await PayoutSvc.finishSends(1000);
  };
  const refundAll = (p: { sourceId: string }, amount = 1000) =>
    PayoutSvc.reversePayoutForSource(p.sourceId, amount, {
      providerId: foxer,
      sourceType,
      key: `${p.sourceId}:refund`,
    });
  /** What the Foxer has, by Stripe's own count. */
  const received = () =>
    bank.transfers.reduce((s, t) => s + t.amount - t.amount_reversed, 0) / 100;

  beforeAll(async () => {
    foxer = (
      await prisma.user.create({
        data: {
          email: `one-${run}@example.com`,
          name: "Foxer",
          password: "pw",
          stripeAccountId: `acct_one_${run}`,
          stripePayoutsEnabled: true,
        },
      })
    ).id;
  });
  beforeEach(async () => {
    await prisma.payout.deleteMany({ where: { providerId: only(foxer) } });
    await prisma.user.update({
      where: { id: foxer },
      data: { stripeAccountId: `acct_one_${run}` },
    });
    Object.assign(bank, {
      transfers: [],
      reversals: [],
      asked: [],
      before: null,
      after: null,
      lost: false,
      down: false,
      refuse: null,
      blind: false,
      reversalDown: false,
    });
  });
  afterAll(async () => {
    await prisma.payoutDeduction.deleteMany({
      where: { sourceId: { startsWith: `one-${run}-` } },
    });
    await prisma.payoutHold.deleteMany({ where: { placedById: only(foxer) } });
    await prisma.auditLog.deleteMany({ where: { actorId: only(foxer) } });
    await prisma.payout.deleteMany({ where: { providerId: only(foxer) } });
    await prisma.user.deleteMany({ where: { id: only(foxer) } });
  });

  it("refuses an admin's retry while the first transfer is on its way", async () => {
    const p = await make();
    let retry: unknown;
    bank.before = async (nth) => {
      if (nth > 1) return;
      retry = await PayoutSvc.retryPayout(p.id, admin()).catch((e) => e);
    };
    await PayoutSvc.fireTransfer(p.id);

    expect(bank.transfers).toHaveLength(1);
    expect(received()).toBe(1000);
    expect(retry).toMatchObject({ code: "PAYOUT_BEING_SENT" });
    expect(await read(p.id)).toMatchObject({
      status: "paid",
      sends: [{ outcome: "sent", transferId: bank.transfers[0].id }],
    });
  });

  it("sends once when many ask at the same moment", async () => {
    const p = await make();
    await Promise.all(
      Array.from({ length: 8 }, () => PayoutSvc.fireTransfer(p.id)),
    );
    expect(bank.asked).toHaveLength(1);
    expect((await read(p.id)).status).toBe("paid");
  });

  it("finds a transfer whose answer was lost", async () => {
    const p = await make();
    bank.lost = true;
    await PayoutSvc.fireTransfer(p.id);
    expect(await read(p.id)).toMatchObject({
      status: "pending",
      failureReason: null,
    });
    bank.lost = false;
    await expect(PayoutSvc.retryPayout(p.id, admin())).rejects.toMatchObject({
      code: "PAYOUT_BEING_SENT",
    });
    await later(p.id);

    expect(received()).toBe(1000);
    expect(await read(p.id)).toMatchObject({
      status: "paid",
      failureMessage: null,
    });
  });

  it("repeats a request that never arrived with the same key and values", async () => {
    const p = await make();
    bank.down = true;
    await PayoutSvc.fireTransfer(p.id);
    // Neither changes what was asked for.
    await prisma.user.update({
      where: { id: foxer },
      data: { stripeAccountId: `acct_new_${run}` },
    });
    bank.down = false;
    await later(p.id);

    expect(new Set(bank.asked).size).toBe(1);
    expect(bank.transfers).toHaveLength(1);
    expect(bank.transfers[0].destination).toBe(`acct_one_${run}`);
    expect((await read(p.id)).status).toBe("paid");
  });

  it("sends one transfer when a slow first try and the sweep overlap", async () => {
    const p = await make();
    bank.before = async (nth) => {
      if (nth === 1) await later(p.id);
    };
    await PayoutSvc.fireTransfer(p.id);

    expect(bank.asked).toHaveLength(2);
    expect(bank.transfers).toHaveLength(1);
    expect(received()).toBe(1000);
    expect((await read(p.id)).status).toBe("paid");
  });

  it("finds a lost transfer after the recipient changed their account", async () => {
    const p = await make({ transferAttempts: 1 });
    bank.transfers.push({
      id: "tr_old",
      amount: 100000,
      amount_reversed: 0,
      destination: `acct_old_${run}`,
      key: "gone",
      body: "",
      metadata: { payoutId: p.id },
    });
    await PayoutSvc.retryPayout(p.id, admin());

    expect(received()).toBe(1000);
    expect((await read(p.id)).providerReference).toBe("tr_old");
  });

  it("sends nothing while Stripe can't be searched, and can start again", async () => {
    const p = await make({ transferAttempts: 1 });
    bank.blind = true;
    await PayoutSvc.fireTransfer(p.id);
    expect(bank.asked).toHaveLength(0);
    bank.blind = false;
    await PayoutSvc.retryPayout(p.id, admin());
    expect(received()).toBe(1000);
  });

  it("starts a new send only after Stripe refused the last one", async () => {
    const p = await make();
    bank.refuse = { statusCode: 400, code: "balance_insufficient" };
    await PayoutSvc.fireTransfer(p.id);
    expect(await read(p.id)).toMatchObject({
      status: "failed",
      failureReason: "stripe_error",
      sends: [{ outcome: "refused" }],
    });
    bank.refuse = null;
    await PayoutSvc.retryPayout(p.id, admin());

    expect(bank.asked).toEqual([`payout:${p.id}:1`, `payout:${p.id}:2`]);
    expect(received()).toBe(1000);
  });

  it("doesn't take a wrong API key for an answer about an earlier try", async () => {
    const p = await make();
    bank.lost = true;
    await PayoutSvc.fireTransfer(p.id);
    bank.lost = false;
    const made = bank.transfers.splice(0); // not listed yet
    bank.refuse = { statusCode: 401 };
    await later(p.id);
    expect((await read(p.id)).status).toBe("pending");

    bank.refuse = null;
    bank.transfers.push(...made);
    await later(p.id);
    expect(received()).toBe(1000);
  });

  it("falls back to the balance as a send of its own", async () => {
    const p = await make({ sourceChargeId: "ch_spent" });
    bank.refuse = { statusCode: 400, param: "source_transaction" };
    bank.before = async (nth) => {
      if (nth === 2) bank.refuse = null;
    };
    await PayoutSvc.fireTransfer(p.id);

    expect(received()).toBe(1000);
    expect((await read(p.id)).sends).toMatchObject([
      { sourceChargeId: "ch_spent", outcome: "refused" },
      { sourceChargeId: null, outcome: "sent" },
    ]);
  });

  it("takes back a lost transfer of a payout refunded meanwhile", async () => {
    const p = await make();
    bank.lost = true;
    bank.before = () => refundAll(p); // the search can't see it yet
    await PayoutSvc.fireTransfer(p.id);
    expect(received()).toBe(1000);
    bank.lost = false;
    bank.before = null;
    await later(p.id);

    expect(received()).toBe(0);
    expect(await read(p.id)).toMatchObject({
      failureReason: "source_refunded",
      sends: [{ outcome: "sent" }],
    });
  });

  it("asks again for a reversal that got no answer", async () => {
    const p = await make();
    bank.before = () => refundAll(p);
    bank.reversalDown = true;
    await PayoutSvc.fireTransfer(p.id);
    expect(received()).toBe(1000);
    bank.reversalDown = false;
    bank.before = null;
    await later(p.id);

    expect(received()).toBe(0);
  });

  it("drops a send Stripe never made once its payout is refunded", async () => {
    const p = await make();
    bank.down = true;
    await PayoutSvc.fireTransfer(p.id);
    await refundAll(p);
    bank.down = false;
    await later(p.id);

    expect(bank.transfers).toHaveLength(0);
    expect((await read(p.id)).sends).toMatchObject([{ outcome: "dropped" }]);
  });

  it("takes back the difference when a lost transfer was refunded in part", async () => {
    const p = await make();
    bank.lost = true;
    await PayoutSvc.fireTransfer(p.id);
    await refundAll(p, 300);
    bank.lost = false;
    await later(p.id);

    const after = await read(p.id);
    expect(after.status).toBe("paid");
    expect(after.payoutAmount.sub(after.reversedAmount).toNumber()).toBe(700);
  });

  it("sends what a stopped process left, but not older or held payouts", async () => {
    const old = new Date(Date.now() - 3_600_000);
    const left = await make();
    const legacy = await make({ autoSend: false });
    const held = await make();
    await prisma.payoutHold.create({
      data: { payoutId: held.id, reason: "checking", placedById: foxer },
    });
    const fresh = await make();
    await prisma.$executeRaw`UPDATE payouts SET "updatedAt" = ${old} WHERE id IN (${left.id}, ${legacy.id}, ${held.id})`;
    await PayoutSvc.finishSends(1000);

    expect(bank.transfers.map((t) => t.metadata.payoutId)).toEqual([left.id]);
    expect((await read(fresh.id)).status).toBe("pending");
    await prisma.payoutHold.deleteMany({ where: { payoutId: held.id } });
  });

  it("does not let unassigned dashboard refunds fill the left-behind payout batch", async () => {
    const blocked = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        make({
          sourceType: PayoutSourceType.sponsorship,
          sourceId: `blocked-${run}-${i}`,
        }),
      ),
    );
    const eligible = await make({
      sourceType: PayoutSourceType.sponsorship,
      sourceId: `eligible-${run}`,
    });
    const refundIds: string[] = [];
    for (const payout of blocked) {
      const refund = await prisma.refund.create({
        data: {
          amount: 1,
          status: "succeeded",
          providerReference: `re_left_behind_${payout.id}`,
        },
      });
      refundIds.push(refund.id);
      await prisma.refundReview.create({
        data: {
          refundId: refund.id,
          bookingIds: [],
          sourceId: payout.sourceId,
        },
      });
    }
    const older = new Date(Date.now() - 7_200_000);
    const newer = new Date(Date.now() - 3_600_000);
    await prisma.$executeRaw`
      UPDATE payouts SET "updatedAt" = ${older}
      WHERE id IN (${Prisma.join(blocked.map((p) => p.id))})`;
    await prisma.$executeRaw`
      UPDATE payouts SET "updatedAt" = ${newer} WHERE id = ${eligible.id}`;

    try {
      await PayoutSvc.finishSends(1);
      expect(
        bank.transfers.map((transfer) => transfer.metadata.payoutId),
      ).toEqual([eligible.id]);
      expect((await read(eligible.id)).status).toBe("paid");
      expect(
        await prisma.payout.count({
          where: {
            id: { in: blocked.map((payout) => payout.id) },
            status: "pending",
          },
        }),
      ).toBe(50);
    } finally {
      await prisma.refund.deleteMany({ where: { id: { in: refundIds } } });
    }
  });

  it("doesn't repeat an unanswered send while the payout is on hold", async () => {
    const p = await make();
    bank.down = true;
    await PayoutSvc.fireTransfer(p.id);
    bank.down = false;
    const hold = await prisma.payoutHold.create({
      data: { payoutId: p.id, reason: "checking", placedById: foxer },
    });
    await later(p.id);
    expect(bank.transfers).toHaveLength(0);

    await prisma.payoutHold.delete({ where: { id: hold.id } });
    await later(p.id);
    expect(received()).toBe(1000);
  });

  it("lets the database hold only one open send for a payout", async () => {
    const p = await make();
    const open = (key: string) =>
      prisma.payoutSend.create({
        data: {
          payoutId: p.id,
          idempotencyKey: `${p.id}:${key}`,
          amount: 1000,
          currency: "PHP",
          destination: "acct",
          leaseUntil: new Date(),
        },
      });
    await open("a");
    await expect(open("b")).rejects.toMatchObject({ code: "P2002" });
  });
});
