import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterAll,
} from "vitest";
import request from "supertest";
import { createTestToken } from "./setup";
import { prisma } from "../src/utils/prisma";

/**
 * Tokens and voice messages whose payment was undone. Stripe is a small fake
 * that keeps each payment's state; the webhook, the services and the database
 * are real.
 */
type Dispute = { status: string; amount: number; currency: string };
const h = vi.hoisted(() => ({
  event: null as unknown,
  paid: new Map<
    string,
    {
      purchaseId: string;
      amount: number;
      refunded: number;
      disputes: Dispute[];
    }
  >(),
}));

vi.mock("stripe", () => ({
  default: class {
    webhooks = { constructEvent: () => h.event };
    paymentIntents = {
      retrieve: async (id: string) => {
        const p = h.paid.get(id)!;
        return {
          id,
          latest_charge: {
            amount: p.amount,
            amount_refunded: p.refunded,
            currency: "php",
            disputed: p.disputes.length > 0,
          },
        };
      },
    };
    disputes = {
      list: async ({ payment_intent }: { payment_intent: string }) => ({
        data: h.paid.get(payment_intent)!.disputes,
      }),
    };
  },
}));

import app from "../src/app";

const run = Math.random().toString(36).slice(2, 8);
const users: string[] = [];
let n = 0;

async function person(earned = 0, bought = 0) {
  const u = await prisma.user.create({
    data: {
      email: `rev_${n++}_${run}@test.com`,
      password: "pw",
      name: "Rev",
      isEmailVerified: true,
      passport: { create: { coins: earned, purchasedCoins: bought } },
    },
  });
  users.push(u.id);
  return u.id;
}

async function purchase(
  userId: string,
  kind: "token_pack" | "voice_package" = "token_pack",
  units = 250,
) {
  const p = await prisma.walletPurchase.create({
    data: {
      userId,
      kind,
      method: "card",
      itemId: "x",
      ...(kind === "token_pack" ? { tokens: units } : { messages: units }),
      pricePhp: 50,
      key: `rev-${run}-${n++}`,
    },
  });
  const intent = `pi_${p.id}`;
  h.paid.set(intent, {
    purchaseId: p.id,
    amount: 5000,
    refunded: 0,
    disputes: [],
  });
  return { id: p.id, intent };
}

async function send(type: string, object: unknown) {
  h.event = { id: `evt_rev_${run}_${n++}`, type, data: { object } };
  const res = await request(app)
    .post("/api/v1/payments/webhook")
    .set("stripe-signature", "sig")
    .set("Content-Type", "application/json")
    .send("{}");
  expect(res.status).toBe(200);
}
const pay = (p: { id: string; intent: string }) =>
  send("checkout.session.completed", {
    id: `cs_${p.id}`,
    payment_status: "paid",
    currency: "php",
    amount_total: 5000,
    payment_intent: p.intent,
    metadata: { walletPurchaseId: p.id },
  });
const refund = (intent: string, total: number) => {
  h.paid.get(intent)!.refunded = total;
  return send("charge.refunded", {
    payment_intent: intent,
    amount: 5000,
    amount_refunded: total,
    refunded: total === 5000,
    currency: "php",
  });
};
const dispute = (intent: string, status: string, step: string) => {
  h.paid.get(intent)!.disputes = [{ status, amount: 5000, currency: "php" }];
  return send(`charge.dispute.${step}`, {
    id: `dp_${intent}`,
    charge: `ch_${intent}`,
    payment_intent: intent,
    amount: 5000,
    currency: "php",
    reason: "fraudulent",
    status,
  });
};
const tokens = async (userId: string) => {
  const p = await prisma.passport.findUniqueOrThrow({ where: { userId } });
  return { earned: p.coins, bought: p.purchasedCoins };
};
const spend = (userId: string, units: number) =>
  prisma.passport.update({
    where: { userId },
    data: { purchasedCoins: { decrement: units } },
  });
const losses = async (purchaseId: string) =>
  (
    await prisma.walletLoss.findMany({
      where: { purchaseId },
      orderBy: { createdAt: "asc" },
    })
  ).map((l) => [l.units, l.amount.toFixed(2)]);
const row = (id: string) =>
  prisma.walletPurchase.findUniqueOrThrow({ where: { id } });

describe("a Token or voice purchase whose payment is undone", () => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  beforeAll(() => {
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  });
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET = secret;
    await prisma.paymentDispute.deleteMany({
      where: { paymentIntentId: { in: [...h.paid.keys()] } },
    });
    await prisma.walletLoss.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    vi.restoreAllMocks();
  });

  it("takes unspent Tokens back once, and says so in the wallet", async () => {
    const ana = await person(40);
    const p = await purchase(ana);
    await pay(p);
    expect(await tokens(ana)).toEqual({ earned: 40, bought: 250 });

    await refund(p.intent, 5000);
    await refund(p.intent, 5000);
    expect(await tokens(ana)).toEqual({ earned: 40, bought: 0 });

    const { data } = (
      await request(app)
        .get("/api/v1/rewards/me")
        .set("Authorization", `Bearer ${createTestToken(ana)}`)
    ).body;
    expect(
      data.boughtHistory.map((e: { coinsDelta: number }) => e.coinsDelta),
    ).toEqual([-250, 250]);
  });

  it("takes back only the refunded part, whatever order it is told in", async () => {
    const ana = await person();
    const p = await purchase(ana);
    await pay(p);
    await refund(p.intent, 1001);
    // 20.02% of 250, rounded up.
    expect((await tokens(ana)).bought).toBe(199);
    await refund(p.intent, 2500);
    expect((await tokens(ana)).bought).toBe(125);
  });

  it("never touches earned Tokens, and remembers what was already spent", async () => {
    const ana = await person(500);
    const p = await purchase(ana);
    await pay(p);
    await spend(ana, 200);
    await refund(p.intent, 5000);
    expect(await tokens(ana)).toEqual({ earned: 500, bought: 0 });
    expect(await row(p.id)).toMatchObject({
      reversedUnits: 250,
      takenBackUnits: 50,
    });

    // A later top-up is its own payment: it is not used for the old one.
    const next = await purchase(ana);
    await pay(next);
    await refund(p.intent, 5000);
    expect((await row(next.id)).takenBackUnits).toBe(0);
  });

  it("holds Tokens during a chargeback and returns them once if it is won", async () => {
    const ana = await person();
    const p = await purchase(ana);
    await pay(p);
    await dispute(p.intent, "warning_needs_response", "created");
    expect((await tokens(ana)).bought).toBe(250);
    await dispute(p.intent, "needs_response", "updated");
    expect((await tokens(ana)).bought).toBe(0);
    await dispute(p.intent, "won", "closed");
    await dispute(p.intent, "won", "closed");
    expect((await tokens(ana)).bought).toBe(250);
    expect(await row(p.id)).toMatchObject({
      reversedUnits: 0,
      takenBackUnits: 0,
    });
  });

  it("keeps Tokens gone when a chargeback is lost", async () => {
    const ana = await person();
    const p = await purchase(ana);
    await pay(p);
    await dispute(p.intent, "needs_response", "created");
    await dispute(p.intent, "lost", "closed");
    expect((await tokens(ana)).bought).toBe(0);
  });

  it("credits nothing when the refund is reported before the payment", async () => {
    const ana = await person();
    const p = await purchase(ana);
    await refund(p.intent, 5000);
    expect((await tokens(ana)).bought).toBe(0);
    await pay(p);
    expect((await tokens(ana)).bought).toBe(0);
    expect(await row(p.id)).toMatchObject({
      status: "completed",
      reversedUnits: 250,
      takenBackUnits: 250,
    });
  });

  it("takes Tokens back once when the same news arrives twice at once", async () => {
    const ana = await person(0, 100);
    const p = await purchase(ana);
    await pay(p);
    h.paid.get(p.intent)!.refunded = 5000;
    const { default: Svc } =
      await import("../src/modules/voice/wallet-reversal.service");
    await Promise.all([1, 2, 3, 4].map(() => Svc.sync(p.intent)));
    expect((await tokens(ana)).bought).toBe(100);
  });

  it("gives Tokens back when the refund fails after all", async () => {
    const ana = await person();
    const p = await purchase(ana);
    await pay(p);
    await refund(p.intent, 5000);
    h.paid.get(p.intent)!.refunded = 0;
    await send("refund.updated", {
      id: `re_${p.id}`,
      status: "failed",
      payment_intent: p.intent,
      metadata: {},
    });
    expect((await tokens(ana)).bought).toBe(250);
  });

  it("takes back unused voice messages of a package, and records it", async () => {
    const ana = await person();
    const p = await purchase(ana, "voice_package", 25);
    await pay(p);
    await prisma.voiceBalance.update({
      where: { userId: ana },
      data: { remaining: { decrement: 5 } },
    });
    await refund(p.intent, 5000);
    const left = await prisma.voiceBalance.findUnique({
      where: { userId: ana },
    });
    expect(left?.remaining).toBe(0);
    const entries = await prisma.voiceEntry.findMany({
      where: { userId: ana, type: "reversed" },
    });
    expect(entries.map((e) => e.delta)).toEqual([-20]);
    expect(await row(p.id)).toMatchObject({
      reversedUnits: 25,
      takenBackUnits: 20,
    });
  });

  it("doesn't lock up when a request is declined as its payment is refunded", async () => {
    const [{ default: Svc }, { default: Requests }] = await Promise.all([
      import("../src/modules/voice/wallet-reversal.service"),
      import("../src/modules/voice-requests/voice-request.service"),
    ]);
    const ben = await person();
    for (let i = 0; i < 8; i++) {
      const ana = await person();
      const p = await purchase(ana);
      await pay(p);
      await spend(ana, 40);
      // Already owing, so both sides want the purchase and the balance.
      h.paid.get(p.intent)!.refunded = 4999;
      await Svc.sync(p.intent);
      const r = await prisma.voiceRequest.create({
        data: {
          fromId: ana,
          toId: ben,
          helloUrl: "voice/hello.m4a",
          helloDurationMs: 1000,
          holdEarned: 0,
          holdBought: 40,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      });
      await Promise.all([
        Svc.sync(p.intent),
        Requests.decline(ben, r.id),
        Svc.sync(p.intent),
      ]);
      expect((await tokens(ana)).bought).toBe(0);
      expect((await row(p.id)).takenBackUnits).toBe(250);
    }
  });

  it("takes Tokens that come back from a declined request", async () => {
    const ana = await person();
    const p = await purchase(ana);
    await pay(p);
    await spend(ana, 40); // held by a voice request
    await refund(p.intent, 5000);
    const ben = await person();
    const r = await prisma.voiceRequest.create({
      data: {
        fromId: ana,
        toId: ben,
        helloUrl: "voice/hello.m4a",
        helloDurationMs: 1000,
        holdEarned: 0,
        holdBought: 40,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const { default: Requests } =
      await import("../src/modules/voice-requests/voice-request.service");
    await Requests.decline(ben, r.id);
    expect((await tokens(ana)).bought).toBe(0);
    expect((await row(p.id)).takenBackUnits).toBe(250);
    // The 40 that were out came back, so nothing is lost any more.
    expect(await losses(p.id)).toEqual([
      [40, "8.00"],
      [-40, "-8.00"],
    ]);
  });

  describe("what FoxPassport loses (D19)", () => {
    const admin = async () => {
      const id = await person();
      const token = createTestToken(id, `admin_${run}@test.com`, [], "admin");
      return (path: string) =>
        request(app)
          .get(`/api/v1/admin${path}`)
          .set("Authorization", `Bearer ${token}`);
    };

    it("writes nothing when everything was unspent", async () => {
      const p = await purchase(await person());
      await pay(p);
      await refund(p.intent, 5000);
      expect(await losses(p.id)).toEqual([]);
    });

    it("writes each change once, and undoes it when a chargeback is won", async () => {
      const ana = await person(30);
      const p = await purchase(ana);
      await pay(p);
      await spend(ana, 200);
      await dispute(p.intent, "needs_response", "created");
      await dispute(p.intent, "under_review", "updated");
      expect(await losses(p.id)).toEqual([[200, "40.00"]]);
      await dispute(p.intent, "won", "closed");
      await dispute(p.intent, "won", "closed");
      expect(await losses(p.id)).toEqual([
        [200, "40.00"],
        [-200, "-40.00"],
      ]);
      expect(await tokens(ana)).toEqual({ earned: 30, bought: 50 });
    });

    it("adds up to the exact price over uneven part refunds", async () => {
      const ana = await person();
      const p = await purchase(ana, "token_pack", 7);
      await pay(p);
      await spend(ana, 7);
      for (const total of [1, 1667, 3333, 5000]) await refund(p.intent, total);
      const { _sum } = await prisma.walletLoss.aggregate({
        where: { purchaseId: p.id },
        _sum: { units: true, amount: true },
      });
      expect(_sum.units).toBe(7);
      expect(_sum.amount?.toFixed(2)).toBe("50.00");
    });

    it("writes it once when the same news arrives four times at once", async () => {
      const ana = await person();
      const p = await purchase(ana);
      await pay(p);
      await spend(ana, 250);
      h.paid.get(p.intent)!.refunded = 5000;
      const { default: Svc } =
        await import("../src/modules/voice/wallet-reversal.service");
      await Promise.all([1, 2, 3, 4].map(() => Svc.sync(p.intent)));
      expect(await losses(p.id)).toEqual([[250, "50.00"]]);
    });

    it("shows admins the loss, and flags chargebacks worth a look", async () => {
      const get = await admin();
      const ana = await person();
      const [a, b] = [await purchase(ana), await purchase(ana)];
      await pay(a);
      await pay(b);
      type Row = { stripeDisputeId: string; flags: string[] };
      const flags = async (query: string, intent: string) => {
        const { body } = await get(`/payment-disputes?limit=100${query}`);
        return (body.data as Row[]).find(
          (d) => d.stripeDisputeId === `dp_${intent}`,
        );
      };

      await dispute(a.intent, "needs_response", "created");
      expect(await flags("", a.intent)).toMatchObject({
        payer: { id: ana, name: "Rev" },
        purchase: { id: a.id, kind: "token_pack", tokens: 250 },
        loss: null,
        flags: [],
        needsReview: false,
      });
      expect(await flags("&review=true", a.intent)).toBeUndefined();

      // The first took its 250 back; the second was spent.
      await spend(ana, 250);
      await dispute(b.intent, "needs_response", "created");
      expect(await flags("", a.intent)).toMatchObject({ flags: ["repeated"] });
      const second = await flags("&review=true", b.intent);
      expect(second).toMatchObject({
        flags: ["repeated", "spent_before_dispute"],
        loss: "50.00",
        needsReview: true,
      });

      const ledger = await get("/wallet-losses?limit=100");
      expect(ledger.status).toBe(200);
      expect(ledger.body.data.entries).toContainEqual(
        expect.objectContaining({
          purchaseId: b.id,
          userName: "Rev",
          kind: "token_pack",
          units: 250,
        }),
      );

      // Winning one leaves a single chargeback, and no loss.
      await dispute(b.intent, "won", "closed");
      expect(await flags("&review=true", a.intent)).toBeUndefined();
      expect(await flags("", b.intent)).toMatchObject({
        flags: [],
        loss: null,
      });
    });

    it("links a chargeback told before its payment was credited", async () => {
      const ana = await person();
      const p = await purchase(ana);
      await dispute(p.intent, "needs_response", "created");
      await pay(p);
      expect(
        await prisma.paymentDispute.findUnique({
          where: { stripeDisputeId: `dp_${p.intent}` },
        }),
      ).toMatchObject({ payerId: ana, walletPurchaseId: p.id });
    });

    it("isn't shown to someone who isn't an admin", async () => {
      const res = await request(app)
        .get("/api/v1/admin/wallet-losses")
        .set("Authorization", `Bearer ${createTestToken(await person())}`);
      expect(res.status).toBe(403);
    });
  });
});
