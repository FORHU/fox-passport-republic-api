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
 * Paying for voice packages and Token top-ups with the phone's payment sheet
 * (a PaymentIntent). Off unless VOICE_IN_APP_CARD_ENABLED=1; for trying the
 * shop with Stripe test keys. Stripe is mocked: the webhook gets whatever
 * `mockEvent` holds.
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

import app from "../src/app";
import { StripeAdapter } from "../src/modules/payment/providers/stripe-adapter";
import VoiceShopService from "../src/modules/voice/voice-shop.service";

describe("paying with the payment sheet (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  const people: Person[] = [];
  const originalSecret = process.env.STRIPE_WEBHOOK_SECRET;
  const originalSwitch = process.env.VOICE_IN_APP_CARD_ENABLED;
  let events = 0;
  let keys = 0;

  async function person() {
    const user = await prisma.user.create({
      data: {
        email: `sheet_${people.length}_${run}@test.com`,
        password: "pw",
        name: `s${people.length}`,
        isEmailVerified: true,
        passport: { create: { coins: 0, purchasedCoins: 0 } },
      },
      select: { id: true, email: true, systemRole: true },
    });
    people.push(user);
    return user;
  }
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const newKey = () => `key-${run}-${keys++}`;
  const pay = (u: Person, url: string, key = newKey()) =>
    request(app)
      .post(`/api/v1/voice${url}`)
      .set("Authorization", auth(u))
      .set("Idempotency-Key", key);
  const balance = async (u: Person) =>
    (
      await request(app)
        .get("/api/v1/voice/balance")
        .set("Authorization", auth(u))
    ).body.data;
  /** What Stripe sends about a purchase's payment intent. */
  const deliver = (
    purchaseId: string,
    over: Record<string, unknown> = {},
    type = "payment_intent.succeeded",
  ) => {
    mockEvent = {
      id: `evt_${run}_${events++}`,
      type,
      data: {
        object: {
          id: `pi_${purchaseId}`,
          currency: "php",
          amount_received: 5000,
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

  const intent = vi.spyOn(StripeAdapter.prototype, "createWalletIntent");
  const secret = vi.spyOn(StripeAdapter.prototype, "walletIntentSecret");
  const refund = vi.spyOn(StripeAdapter.prototype, "refund");

  beforeAll(() => {
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
  });

  beforeEach(() => {
    process.env.VOICE_IN_APP_CARD_ENABLED = "1";
    vi.spyOn(VoiceShopService, "open").mockResolvedValue({
      packages: true,
      money: true,
    });
    intent.mockReset();
    intent.mockImplementation(async ({ id }) => ({
      paymentIntentId: `pi_${id}`,
      clientSecret: `pi_${id}_secret_x`,
    }));
    secret.mockReset();
    secret.mockImplementation(async (id) => `${id}_secret_x`);
    refund.mockReset().mockResolvedValue({
      providerReference: "re_orphan_test",
      status: "succeeded",
    });
  });

  afterAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET = originalSecret;
    if (originalSwitch === undefined) {
      delete process.env.VOICE_IN_APP_CARD_ENABLED;
    } else {
      process.env.VOICE_IN_APP_CARD_ENABLED = originalSwitch;
    }
    await prisma.user.deleteMany({
      where: { id: { in: people.map((p) => p.id) } },
    });
    vi.restoreAllMocks();
  });

  it("is off unless the switch is on", async () => {
    process.env.VOICE_IN_APP_CARD_ENABLED = "0";
    const ana = await person();
    const res = await pay(ana, "/token-packs/token-pack-250/pay");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("IN_APP_CARD_OFF");
    expect(intent).not.toHaveBeenCalled();
  });

  it("needs the shop to be selling for money", async () => {
    vi.spyOn(VoiceShopService, "open").mockResolvedValue({
      packages: true,
      money: false,
    });
    const ana = await person();
    const res = await pay(ana, "/token-packs/token-pack-250/pay");
    expect(res.body.code).toBe("VOICE_SALES_CLOSED");
  });

  it("answers with a client secret, and the same one on a retry", async () => {
    const ana = await person();
    const key = newKey();
    const first = await pay(ana, "/token-packs/token-pack-250/pay", key);
    expect(first.status).toBe(200);
    const { id, status, clientSecret } = first.body.data;
    expect(status).toBe("pending");
    expect(clientSecret).toBe(`pi_${id}_secret_x`);

    const again = await pay(ana, "/token-packs/token-pack-250/pay", key);
    expect(again.body.data.id).toBe(id);
    expect(again.body.data.clientSecret).toBe(`pi_${id}_secret_x`);
    expect(intent).toHaveBeenCalledTimes(1);
    expect(secret).toHaveBeenCalledTimes(1);

    const other = await pay(ana, "/packages/voice-pack-25/pay", key);
    expect(other.status).toBe(409);
  });

  it("credits a top-up once, when the payment succeeded", async () => {
    const ana = await person();
    const { id } = (await pay(ana, "/token-packs/token-pack-250/pay")).body
      .data;

    await deliver(id, { amount_received: 100 });
    await deliver(id, { currency: "usd" });
    expect((await balance(ana)).tokens).toMatchObject({ bought: 0 });

    expect((await deliver(id)).status).toBe(200);
    await deliver(id);
    expect((await balance(ana)).tokens).toMatchObject({ bought: 250 });
    expect(
      await prisma.walletPurchase.findUnique({ where: { id } }),
    ).toMatchObject({ status: "completed", paymentIntentId: `pi_${id}` });
  });

  it("credits a package paid for with the sheet", async () => {
    const ana = await person();
    const { id } = (await pay(ana, "/packages/voice-pack-60/pay")).body.data;
    await deliver(id, { amount_received: 10000 });
    expect((await balance(ana)).remaining).toBe(60);
  });

  it("expires cancelled purchases but keeps and retries a purchase after Stripe times out", async () => {
    const ana = await person();
    const { id } = (await pay(ana, "/token-packs/token-pack-250/pay")).body
      .data;
    await deliver(id, {}, "payment_intent.canceled");
    expect(
      await prisma.walletPurchase.findUnique({ where: { id } }),
    ).toMatchObject({ status: "expired" });
    expect((await balance(ana)).tokens).toMatchObject({ bought: 0 });

    const key = newKey();
    intent.mockRejectedValueOnce(new Error("Stripe response timed out"));
    expect(
      (await pay(ana, "/token-packs/token-pack-250/pay", key)).status,
    ).toBe(502);
    const retained = await prisma.walletPurchase.findUnique({
      where: { key: `${ana.id}:${key}` },
    });
    if (!retained) throw new Error("The pending purchase was deleted");
    expect(retained).toMatchObject({
      status: "pending",
      paymentIntentId: null,
    });

    const retry = await pay(ana, "/token-packs/token-pack-250/pay", key);
    expect(retry.status).toBe(200);
    expect(retry.body.data.id).toBe(retained.id);
    await deliver(retained.id);
    await deliver(retained.id);
    expect((await balance(ana)).tokens).toMatchObject({ bought: 250 });
    expect(
      await prisma.walletPurchase.findUnique({ where: { id: retained.id } }),
    ).toMatchObject({ status: "completed" });
  });

  it("requests one idempotent refund when a successful intent has no purchase", async () => {
    const orphanId = `missing-${run}`;
    await deliver(orphanId);
    await deliver(orphanId);

    expect(refund).toHaveBeenCalledTimes(2);
    expect(refund).toHaveBeenNthCalledWith(
      1,
      `pi_${orphanId}`,
      undefined,
      `wallet-orphan:pi_${orphanId}`,
    );
    expect(refund).toHaveBeenNthCalledWith(
      2,
      `pi_${orphanId}`,
      undefined,
      `wallet-orphan:pi_${orphanId}`,
    );
  });
});
