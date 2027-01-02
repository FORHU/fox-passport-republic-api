import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";
import request from "supertest";
import type { SystemRole } from "@prisma/client";
import { createTestToken } from "./setup";
import { prisma } from "../src/utils/prisma";

/**
 * Buying voice packages with Tokens or money, and topping up Tokens
 * (api#659). Stripe is mocked: the webhook gets whatever `mockEvent` holds.
 */
let mockEvent: { id: string; type: string; data: { object: unknown } };

vi.mock("stripe", () => ({
  default: class {
    webhooks = { constructEvent: vi.fn(() => mockEvent) };
    // Nothing here is refunded; see wallet-reversal.integration.test.ts.
    paymentIntents = {
      retrieve: vi.fn(async () => ({
        latest_charge: { amount: 5000, amount_refunded: 0, disputed: false },
      })),
    };
  },
}));

// Imported after the mock so the app's own `new Stripe(...)` picks it up.
import app from "../src/app";
import { StripeAdapter } from "../src/modules/payment/providers/stripe-adapter";
import VoiceService from "../src/modules/voice/voice.service";
import VoiceShopService from "../src/modules/voice/voice-shop.service";

describe("buying voice messages and Tokens (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  const people: Person[] = [];
  const originalSecret = process.env.STRIPE_WEBHOOK_SECRET;
  let events = 0;
  let keys = 0;

  async function person(
    earned = 0,
    bought = 0,
    systemRole: SystemRole = "user",
  ) {
    const user = await prisma.user.create({
      data: {
        email: `shop_${people.length}_${run}@test.com`,
        password: "pw",
        name: `s${people.length}`,
        isEmailVerified: true,
        systemRole,
        passport: { create: { coins: earned, purchasedCoins: bought } },
      },
      select: { id: true, email: true, systemRole: true },
    });
    people.push(user);
    return user;
  }
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const newKey = () => `key-${run}-${keys++}`;
  const get = (u: Person, url: string) =>
    request(app).get(`/api/v1/voice${url}`).set("Authorization", auth(u));
  const buy = (
    u: Person,
    method: "tokens" | "card",
    packageId = "voice-pack-25",
    key = newKey(),
  ) =>
    request(app)
      .post(`/api/v1/voice/packages/${packageId}/buy`)
      .set("Authorization", auth(u))
      .set("Idempotency-Key", key)
      .send({ method });
  const topUp = (u: Person, key = newKey(), packId = "token-pack-250") =>
    request(app)
      .post(`/api/v1/voice/token-packs/${packId}/buy`)
      .set("Authorization", auth(u))
      .set("Idempotency-Key", key);
  const wallet = async (u: Person) => {
    const { data } = (await get(u, "/balance")).body;
    return { messages: data.remaining as number, ...data.tokens };
  };
  /** What Stripe sends about a purchase's session. */
  const deliver = async (
    purchaseId: string,
    over: Record<string, unknown> = {},
    type = "checkout.session.completed",
  ) => {
    mockEvent = {
      id: `evt_${run}_${events++}`,
      type,
      data: {
        object: {
          id: `cs_${purchaseId}`,
          payment_status: "paid",
          currency: "php",
          amount_total: 5000,
          payment_intent: `pi_${purchaseId}`,
          metadata: { walletPurchaseId: purchaseId },
          ...over,
        },
      },
    };
    return request(app)
      .post("/api/v1/payments/webhook")
      .set("stripe-signature", "test-signature")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ type }));
  };

  /** The shop switches, on for every test but the first. */
  const bothOn = () =>
    vi
      .spyOn(VoiceShopService, "open")
      .mockResolvedValue({ packages: true, money: true });
  const session = vi.spyOn(StripeAdapter.prototype, "createWalletCheckout");

  beforeAll(() => {
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
  });

  beforeEach(() => {
    bothOn();
    session.mockReset();
    session.mockImplementation(async ({ id }) => ({
      providerSessionId: `cs_${id}`,
      url: `https://stripe.test/${id}`,
    }));
  });

  afterAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET = originalSecret;
    await prisma.user.deleteMany({
      where: { id: { in: people.map((p) => p.id) } },
    });
    vi.restoreAllMocks();
  });

  it("sells nothing until the switches are on", async () => {
    vi.mocked(VoiceShopService.open).mockRestore();
    const charging = vi.spyOn(VoiceService, "chargingOn");
    const ana = await person(1000);

    charging.mockResolvedValue(false);
    expect((await get(ana, "/shop")).body.data).toEqual({
      money: false,
      packages: [],
      tokenPacks: [],
    });
    expect((await buy(ana, "tokens")).body.code).toBe("VOICE_SALES_CLOSED");

    // Charging on: packages for Tokens, still nothing for money.
    charging.mockResolvedValue(true);
    const shop = (await get(ana, "/shop")).body.data;
    expect(shop.money).toBe(false);
    expect(shop.packages[0]).toEqual({
      id: "voice-pack-25",
      messages: 25,
      pricePhp: 50,
      priceTokens: 250,
    });
    expect((await buy(ana, "card")).status).toBe(403);
    expect((await topUp(ana)).status).toBe(403);
    expect(await wallet(ana)).toEqual({ messages: 0, earned: 1000, bought: 0 });
    charging.mockRestore();
  });

  it("spends bought Tokens first, then earned ones", async () => {
    const ana = await person(500, 60);
    const key = newKey();

    const first = await buy(ana, "tokens", "voice-pack-25", key);
    expect(first.body.data).toMatchObject({
      status: "completed",
      messages: 25,
    });
    // A retry buys nothing more.
    const again = await buy(ana, "tokens", "voice-pack-25", key);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect(await wallet(ana)).toEqual({ messages: 25, earned: 310, bought: 0 });
    expect((await buy(ana, "tokens", "voice-pack-60", key)).status).toBe(409);

    const history = (await get(ana, "/purchases")).body.data;
    expect(history).toEqual([
      expect.objectContaining({
        method: "tokens",
        messages: 25,
        boughtTokensSpent: 60,
        earnedTokensSpent: 190,
      }),
    ]);
  });

  it("refuses without enough Tokens, and never spends them twice", async () => {
    const poor = await person(249);
    const refused = await buy(poor, "tokens");
    expect(refused.status).toBe(402);
    expect(refused.body.code).toBe("TOKENS_NOT_ENOUGH");
    expect(await wallet(poor)).toEqual({ messages: 0, earned: 249, bought: 0 });

    const ana = await person(200, 50);
    const both = await Promise.all([buy(ana, "tokens"), buy(ana, "tokens")]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 402]);
    expect(await wallet(ana)).toEqual({ messages: 25, earned: 0, bought: 0 });

    // The same request twice at once buys once.
    const ben = await person(500);
    const key = newKey();
    const same = await Promise.all(
      [1, 2].map(() => buy(ben, "tokens", "voice-pack-25", key)),
    );
    expect(same.map((r) => r.status)).toEqual([200, 200]);
    expect(await wallet(ben)).toEqual({ messages: 25, earned: 250, bought: 0 });
  });

  it("credits a top-up once, when Stripe says it was paid", async () => {
    const ana = await person(7);
    const key = newKey();
    const started = await topUp(ana, key);
    const { id, checkoutUrl, status } = started.body.data;
    expect(status).toBe("pending");
    expect(checkoutUrl).toBe(`https://stripe.test/${id}`);
    // A retry returns the same checkout without asking Stripe again.
    expect((await topUp(ana, key)).body.data.id).toBe(id);
    expect(session).toHaveBeenCalledTimes(1);

    await deliver(id, { payment_status: "unpaid" });
    await deliver(id, { amount_total: 100 });
    await deliver(id, { currency: "usd" });
    expect(await wallet(ana)).toEqual({ messages: 0, earned: 7, bought: 0 });

    expect((await deliver(id)).status).toBe(200);
    await deliver(id);
    await deliver(id, {}, "checkout.session.async_payment_succeeded");
    expect(await wallet(ana)).toEqual({ messages: 0, earned: 7, bought: 250 });
    expect((await get(ana, "/purchases")).body.data).toEqual([
      expect.objectContaining({ method: "card", tokens: 250, pricePhp: 50 }),
    ]);
  });

  it("credits a package bought with money", async () => {
    const ana = await person();
    const { id } = (await buy(ana, "card", "voice-pack-60")).body.data;
    expect((await wallet(ana)).messages).toBe(0);

    await deliver(id, { amount_total: 10000 });
    await deliver(id, { amount_total: 10000 });
    expect((await wallet(ana)).messages).toBe(60);
  });

  it("expires cancelled purchases but keeps and retries a purchase after Stripe times out", async () => {
    const ana = await person();
    const { id } = (await topUp(ana)).body.data;
    await deliver(id, { payment_status: "unpaid" }, "checkout.session.expired");
    expect(
      await prisma.walletPurchase.findUnique({ where: { id } }),
    ).toMatchObject({ status: "expired" });

    const key = newKey();
    session.mockRejectedValueOnce(new Error("Stripe response timed out"));
    expect((await topUp(ana, key)).status).toBe(502);
    const retained = await prisma.walletPurchase.findUnique({
      where: { key: `${ana.id}:${key}` },
    });
    if (!retained) throw new Error("The pending purchase was deleted");
    expect(retained).toMatchObject({
      status: "pending",
      stripeSessionId: null,
    });

    const retry = await topUp(ana, key);
    expect(retry.status).toBe(200);
    expect(retry.body.data.id).toBe(retained.id);
    await deliver(retained.id);
    await deliver(retained.id);
    expect((await wallet(ana)).bought).toBe(250);
    expect(
      await prisma.walletPurchase.findUnique({ where: { id: retained.id } }),
    ).toMatchObject({ status: "completed" });
  });

  it("never lets bought Tokens buy a reward", async () => {
    const ana = await person(0, 1000);
    const reward = await prisma.coinReward.create({
      data: {
        title: `Voucher ${run}`,
        coinCost: 10,
        rewardType: "booking_voucher",
        discountPhp: 1,
      },
    });
    const res = await request(app)
      .post("/api/v1/rewards/redeem")
      .set("Authorization", auth(ana))
      .send({ rewardId: reward.id });
    expect(res.status).toBe(400);
    expect(await wallet(ana)).toMatchObject({ bought: 1000 });
    await prisma.coinReward.delete({ where: { id: reward.id } });
  });

  it("shows bought Tokens in the wallet, with where they came from and went (api#880)", async () => {
    const ana = await person(500, 60);
    const ben = await person();

    // 60 bought Tokens and 190 earned ones pay for the package.
    await buy(ana, "tokens");
    // A top-up shows once Stripe says it was paid; an unpaid one never does.
    const { id: paid } = (await topUp(ana)).body.data;
    await deliver(paid);
    await topUp(ana);
    // A voice request ben accepted spent 40 bought Tokens; a declined one gave
    // its hold back, so it spent nothing.
    const hello = {
      fromId: ana.id,
      toId: ben.id,
      helloUrl: "voice/hello.m4a",
      helloDurationMs: 1000,
      holdEarned: 0,
      expiresAt: new Date(Date.now() + 86_400_000),
      answeredAt: new Date(),
    };
    const accepted = await prisma.voiceRequest.create({
      data: { ...hello, holdBought: 40, status: "accepted" },
    });
    await prisma.voiceRequest.create({
      data: { ...hello, holdBought: 30, status: "declined" },
    });

    const { data } = (
      await request(app)
        .get("/api/v1/rewards/me")
        .set("Authorization", auth(ana))
    ).body;

    // Earned Tokens stay apart, so rewards still see only those.
    expect(data).toMatchObject({ coins: 310, purchasedCoins: 250 });
    // Bought Tokens have their own list, newest first; `history`, which
    // clients read as earned Tokens, gets none of it.
    expect(data.boughtHistory).toEqual([
      expect.objectContaining({
        id: accepted.id,
        type: "bought",
        boughtFor: "voice_request",
        coinsDelta: -40,
      }),
      expect.objectContaining({
        id: paid,
        boughtFor: "top_up",
        coinsDelta: 250,
      }),
      expect.objectContaining({
        boughtFor: "voice_package",
        coinsDelta: -60,
        messages: 25,
      }),
    ]);
    expect(data.history).toEqual([]);
  });

  it("lets only an admin change prices", async () => {
    const ana = await person();
    const admin = await person(0, 0, "admin");
    const patch = (u: Person, body: object) =>
      request(app)
        .patch("/api/v1/voice/admin/token-packs/token-pack-1000")
        .set("Authorization", auth(u))
        .send(body);

    expect((await patch(ana, { pricePhp: 1 })).status).toBe(403);
    expect((await patch(admin, { pricePhp: -1 })).status).toBe(400);
    expect((await patch(admin, { pricePhp: 190 })).status).toBe(200);
    expect(
      Number(
        (
          await prisma.tokenPack.findUnique({
            where: { id: "token-pack-1000" },
          })
        )?.pricePhp,
      ),
    ).toBe(190);
    await patch(admin, { pricePhp: 200 });
  });
});
