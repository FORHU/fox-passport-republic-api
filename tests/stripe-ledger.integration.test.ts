import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { createTestToken } from "./setup";
import { prisma } from "../src/utils/prisma";

/** Our copy of Stripe's balance movements (D20). Stripe is a fake list. */
type Movement = { id: string; created: number };
const h = vi.hoisted(() => ({
  all: [] as Movement[],
  asked: [] as { created?: { gte: number }; starting_after?: string }[],
  failOnPage: 0,
}));
vi.mock("stripe", () => ({
  default: class {
    balanceTransactions = {
      list: async (p: (typeof h.asked)[number]) => {
        h.asked.push({ ...p });
        if (h.failOnPage && h.asked.length === h.failOnPage) {
          throw new Error("down");
        }
        const rows = h.all
          .filter((b) => b.created >= (p.created?.gte ?? 0))
          .sort((a, b) => b.created - a.created);
        const at = p.starting_after
          ? rows.findIndex((b) => b.id === p.starting_after) + 1
          : 0;
        // Two a page, so paging is tried too.
        const data = rows.slice(at, at + 2);
        return { data, has_more: at + 2 < rows.length };
      },
    };
  },
}));

import app from "../src/app";
import Svc from "../src/modules/stripe-ledger/stripe-ledger.service";

const run = Math.random().toString(36).slice(2, 8);
// Long ago, so other tests' rows are never in the period.
const T0 = Date.UTC(2020, 0, 10) / 1000;
const fee = (amount: number, description: string) => ({
  type: "stripe_fee",
  amount,
  description,
});
let n = 0;
const movement = (type: string, over: object) => ({
  id: `txn_${run}_${n}`,
  type,
  currency: "usd",
  created: T0 + n++ * 3600,
  exchange_rate: null,
  description: null,
  fee_details: [],
  source: null,
  ...over,
});
const pi = (name: string) => `pi_${name}_${run}`;
const charge = (name: string, php: number) =>
  movement("charge", {
    amount: 1633,
    net: 1540,
    exchange_rate: 0.0155554,
    fee_details: [
      fee(77, "Stripe processing fees"),
      fee(16, "Stripe currency conversion fee"),
    ],
    source: {
      id: `ch_${name}`,
      amount: php * 100,
      currency: "php",
      payment_intent: pi(name),
    },
  });

const entries = () =>
  prisma.stripeEntry.findMany({
    where: { id: { startsWith: `txn_${run}` } },
    orderBy: { createdAt: "asc" },
  });
let admin = "";

beforeAll(async () => {
  await prisma.stripeEntry.deleteMany({});
  const user = await prisma.user.create({
    data: { email: `sl_${run}@test.com`, password: "pw", name: "Admin" },
  });
  admin = user.id;
});
afterAll(async () => {
  await prisma.stripeEntry.deleteMany({});
  await prisma.payment.deleteMany({
    where: { providerReference: { endsWith: run } },
  });
  await prisma.payout.deleteMany({ where: { providerId: admin } });
  await prisma.user.deleteMany({ where: { id: admin } });
});

const get = (path: string, role: "admin" | "user" = "admin") =>
  request(app)
    .get(`/api/v1/admin${path}`)
    .set(
      "Authorization",
      `Bearer ${createTestToken(admin, `sl_${run}@test.com`, [], role)}`,
    );

describe("Stripe's movements", () => {
  it("saves nothing when it can't read all of them", async () => {
    h.all = [charge("a", 1050), charge("b", 1050), charge("c", 1050)] as never;
    h.failOnPage = 2;
    await expect(Svc.importNew()).rejects.toThrow("down");
    expect(await entries()).toHaveLength(0);
    h.failOnPage = 0;
  });

  it("copies each once, and then asks only for what is new", async () => {
    expect(await Svc.importNew()).toBe(3);
    expect(await Svc.importNew()).toBe(0);
    expect(h.asked.at(-1)?.created?.gte).toBeGreaterThan(0);
    expect((await entries())[0]).toMatchObject({
      type: "charge",
      paymentIntentId: pi("a"),
      sourceCurrency: "PHP",
      currency: "USD",
    });
    const [first] = await entries();
    expect(first.sourceAmount?.toFixed(2)).toBe("1050.00");
    expect(first.amount.toFixed(2)).toBe("16.33");
    expect(first.exchangeRate?.toNumber()).toBe(0.0155554);
  });

  it("adds up the costs by kind", async () => {
    h.all.push(
      movement("adjustment", {
        amount: -78,
        net: -1578,
        fee_details: [fee(1500, "Dispute fee")],
      }) as never,
      movement("stripe_fee", {
        amount: -250,
        net: -250,
        description: "Cross-border payout fee",
      }) as never,
      movement("charge", {
        currency: "jpy",
        amount: 5000,
        net: 4820,
        fee_details: [fee(180, "Stripe processing fees")],
      }) as never,
    );
    expect(await Svc.importNew()).toBe(3);
    const { status, body } = await get(
      "/stripe-costs?from=2020-01-01&to=2020-02-01",
    );
    expect(status).toBe(200);
    expect(body.data.costs).toEqual([
      expect.objectContaining({ currency: "JPY", processingCost: "180.00" }),
      {
        currency: "USD",
        processingCost: "2.31",
        conversionCost: "0.48",
        payoutCost: "2.50",
        disputeCost: "15.00",
        otherCost: "0.00",
        total: "20.29",
      },
    ]);
  });

  it("finds what doesn't match our records", async () => {
    const createdAt = new Date((T0 + 86_400) * 1000);
    const paid = { method: "card", status: "paid", createdAt } as const;
    await prisma.payment.createMany({
      data: [
        { ...paid, amount: 1050, providerReference: pi("a") },
        { ...paid, amount: 1000, providerReference: pi("b") },
        { ...paid, amount: 70, providerReference: pi("gone") },
      ],
    });
    h.all.push(
      movement("transfer", {
        amount: -10000,
        net: -10000,
        source: { id: `tr_ok_${run}`, amount: 10000, currency: "usd" },
      }) as never,
    );
    await Svc.importNew();
    const payout = (ref: string, payoutAmount: number) => ({
      providerId: admin,
      sourceType: "event_asset_transaction" as const,
      sourceId: ref,
      allocationAmount: payoutAmount,
      payoutAmount,
      currency: "USD",
      status: "paid" as const,
      providerReference: ref,
      paidAt: createdAt,
    });
    await prisma.payout.createMany({
      data: [payout(`tr_ok_${run}`, 100), payout(`tr_gone_${run}`, 5)],
    });
    const { body } = await get("/stripe-mismatches");
    const found = (body.data as { problem: string; reference: string }[])
      .filter((m) => m.reference.endsWith(run))
      .map((m) => `${m.problem} ${m.reference.split("_")[1]}`)
      .sort();
    expect(found).toEqual([
      "payment_amount_differs b",
      "payment_not_at_stripe gone",
      "payment_not_recorded c",
      "payout_not_at_stripe gone",
    ]);
  });

  it("is for admins only", async () => {
    expect((await get("/stripe-costs", "user")).status).toBe(403);
    expect((await get("/stripe-mismatches", "user")).status).toBe(403);
  });
});
