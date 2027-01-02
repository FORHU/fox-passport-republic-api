import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";

const state = vi.hoisted(() => ({
  event: null as unknown,
  rejectSignature: false,
}));

vi.mock("stripe", () => ({
  default: class {
    webhooks = {
      constructEvent: () => {
        if (state.rejectSignature) throw new Error("Invalid signature");
        return state.event;
      },
    };
    customers = { create: async () => ({ id: "cus_codex_test" }) };
    paymentIntents = {
      retrieve: async (id: string) => ({ id, latest_charge: null }),
    };
  },
}));

import app from "../src/app";
import PaymentSvc from "../src/modules/payment/payment.service";
import { prisma } from "../src/utils/prisma";

const run = Math.random().toString(36).slice(2, 10);
const originalWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
const userIds: string[] = [];
const eventIds: string[] = [];
let sequence = 0;

async function makePerson() {
  const user = await prisma.user.create({
    data: {
      email: `webhook-routing-${run}-${sequence++}@test.com`,
      password: "test-only",
      name: "Webhook Routing Test",
      isEmailVerified: true,
      passport: { create: { coins: 0, purchasedCoins: 0 } },
    },
  });
  userIds.push(user.id);
  return user.id;
}

async function makePurchase(userId: string) {
  return prisma.walletPurchase.create({
    data: {
      userId,
      kind: "token_pack",
      method: "card",
      itemId: "routing-test-pack",
      tokens: 250,
      pricePhp: 50,
      key: `routing-${run}-${sequence++}`,
    },
  });
}

function paymentSucceeded(id: string, purchaseId: string, account?: string) {
  return {
    id,
    ...(account ? { account } : {}),
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: `pi_${id}`,
        currency: "php",
        amount: 5000,
        amount_received: 5000,
        metadata: { walletPurchaseId: purchaseId },
      },
    },
  };
}

function post(event: unknown) {
  const id = (event as { id: string }).id;
  eventIds.push(id);
  state.event = event;
  return request(app)
    .post("/api/v1/payments/webhook")
    .set("stripe-signature", "codex-test-signature")
    .set("Content-Type", "application/json")
    .send("{}");
}

beforeAll(() => {
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
});

afterAll(async () => {
  if (originalWebhookSecret === undefined) {
    delete process.env.STRIPE_WEBHOOK_SECRET;
  } else {
    process.env.STRIPE_WEBHOOK_SECRET = originalWebhookSecret;
  }
  await prisma.paymentProviderEvent.deleteMany({
    where: { provider: "stripe", providerEventId: { in: eventIds } },
  });
  await prisma.walletPurchase.deleteMany({
    where: { userId: { in: userIds } },
  });
  await prisma.passport.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
});

describe("payment webhook account routing", () => {
  it("acknowledges connected-account payment events without crediting tokens", async () => {
    const userId = await makePerson();
    const purchase = await makePurchase(userId);

    const response = await post(
      paymentSucceeded(`connected-${run}`, purchase.id, "acct_connected_test"),
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ received: true });
    expect(
      (await prisma.passport.findUniqueOrThrow({ where: { userId } }))
        .purchasedCoins,
    ).toBe(0);
    expect(
      (
        await prisma.walletPurchase.findUniqueOrThrow({
          where: { id: purchase.id },
        })
      ).status,
    ).toBe("pending");
  });

  it("settles a platform event once when deliveries overlap", async () => {
    const userId = await makePerson();
    const purchase = await makePurchase(userId);
    const event = paymentSucceeded(`platform-${run}`, purchase.id);

    const responses = await Promise.all([post(event), post(event)]);

    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    expect(
      (await prisma.passport.findUniqueOrThrow({ where: { userId } }))
        .purchasedCoins,
    ).toBe(250);
    expect(
      (
        await prisma.walletPurchase.findUniqueOrThrow({
          where: { id: purchase.id },
        })
      ).status,
    ).toBe("completed");
  });

  it("still dispatches connected-account lifecycle updates", async () => {
    const handler = vi
      .spyOn(PaymentSvc, "handleStripeEvent")
      .mockResolvedValue(undefined);
    try {
      const response = await post({
        id: `account-update-${run}`,
        account: "acct_connected_test",
        type: "account.updated",
        data: { object: { id: "acct_connected_test" } },
      });

      expect(response.status).toBe(200);
      expect(handler).toHaveBeenCalledOnce();
    } finally {
      handler.mockRestore();
    }
  });

  it("rejects events with an invalid signature", async () => {
    state.rejectSignature = true;
    try {
      const response = await post({
        id: `bad-signature-${run}`,
        type: "payment_intent.succeeded",
        data: { object: {} },
      });
      expect(response.status).toBe(400);
    } finally {
      state.rejectSignature = false;
    }
  });
});
