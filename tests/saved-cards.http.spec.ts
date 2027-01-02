import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";

/** Stripe, as far as saved cards use it. */
const stripeApi = vi.hoisted(() => ({
  createCustomer: vi.fn(),
  listMethods: vi.fn(),
  retrieveMethod: vi.fn(),
  detach: vi.fn(),
  updateIntent: vi.fn(),
}));
vi.mock("stripe", () => ({
  default: class {
    customers = {
      create: stripeApi.createCustomer,
      listPaymentMethods: stripeApi.listMethods,
    };
    paymentMethods = {
      retrieve: stripeApi.retrieveMethod,
      detach: stripeApi.detach,
    };
    paymentIntents = { update: stripeApi.updateIntent };
  },
}));

import request from "supertest";
import type { SystemRole } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import PaymentSvc from "../src/modules/payment/payment.service";
import SavedCardsSvc from "../src/modules/payment/saved-cards.service";

/**
 * Saved cards (api#879): one Stripe customer per user, the caller's own cards
 * listed and removed, and older payments given the payer's customer. Stripe is
 * mocked.
 */
describe("saved cards (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  const people: Person[] = [];
  let customers = 0;

  async function person(customer: string | null = null) {
    const user = await prisma.user.create({
      data: {
        email: `cards_${people.length}_${run}@test.com`,
        password: "pw",
        name: `c${people.length}`,
        isEmailVerified: true,
        stripeCustomerId: customer,
      },
      select: { id: true, email: true, systemRole: true },
    });
    people.push(user);
    return user;
  }
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const stored = async (u: Person) =>
    (
      await prisma.user.findUniqueOrThrow({
        where: { id: u.id },
        select: { stripeCustomerId: true },
      })
    ).stripeCustomerId;
  const card = (
    id: string,
    customer: string,
    fingerprint: string,
    last4 = "4242",
  ) => ({
    id,
    customer,
    card: {
      brand: "visa",
      last4,
      exp_month: 12,
      exp_year: 2030,
      fingerprint,
    },
  });

  beforeAll(() => {
    // Each new customer gets its own id, as Stripe does once a key expires.
    stripeApi.createCustomer.mockImplementation(async () => ({
      id: `cus_${run}_${customers++}`,
    }));
  });

  beforeEach(() => {
    stripeApi.createCustomer.mockClear();
    stripeApi.listMethods.mockReset();
    stripeApi.retrieveMethod.mockReset();
    stripeApi.detach.mockReset();
    stripeApi.updateIntent.mockReset();
  });

  afterAll(async () => {
    await prisma.user.deleteMany({
      where: { id: { in: people.map((p) => p.id) } },
    });
  });

  describe("the Stripe customer", () => {
    it("is made once, even for two payments at the same moment", async () => {
      const u = await person();

      const [a, b] = await Promise.all([
        SavedCardsSvc.customerFor(u.id),
        SavedCardsSvc.customerFor(u.id),
      ]);

      expect(a).toEqual(expect.stringMatching(/^cus_/));
      expect(b).toBe(a);
      expect(await stored(u)).toBe(a);
      for (const [params, options] of stripeApi.createCustomer.mock.calls) {
        expect(params).toEqual({ metadata: { userId: u.id } });
        expect(options).toEqual({ idempotencyKey: `customer:${u.id}` });
      }

      // Later payments use the one stored, without asking Stripe.
      stripeApi.createCustomer.mockClear();
      expect(await SavedCardsSvc.customerFor(u.id)).toBe(a);
      expect(stripeApi.createCustomer).not.toHaveBeenCalled();
    });

    it("is skipped when Stripe can't make one, so the payment goes on", async () => {
      const u = await person();
      stripeApi.createCustomer.mockRejectedValueOnce(new Error("down"));
      const quiet = vi.spyOn(console, "error").mockImplementation(() => {});

      expect(await SavedCardsSvc.customerFor(u.id)).toBeNull();
      expect(await stored(u)).toBeNull();
      quiet.mockRestore();
    });

    it("is given to an older payment that is still open, and only to that", async () => {
      stripeApi.updateIntent.mockImplementation(async (id, params) => ({
        id,
        status: "requires_payment_method",
        ...params,
      }));
      const open = { id: "pi_open", status: "requires_payment_method" };

      const given = await SavedCardsSvc.withCustomer(open, "cus_x");
      expect(stripeApi.updateIntent).toHaveBeenCalledWith("pi_open", {
        customer: "cus_x",
      });
      expect(given.customer).toBe("cus_x");

      stripeApi.updateIntent.mockClear();
      for (const intent of [
        { id: "pi_has", status: "requires_payment_method", customer: "cus_y" },
        { id: "pi_paid", status: "succeeded" },
      ]) {
        expect(await SavedCardsSvc.withCustomer(intent, "cus_x")).toBe(intent);
      }
      expect(await SavedCardsSvc.withCustomer(open, null)).toBe(open);
      expect(stripeApi.updateIntent).not.toHaveBeenCalled();
    });

    it("marks an open payment to save its card when the payer asks", async () => {
      stripeApi.updateIntent.mockImplementation(async (id, params) => ({
        id,
        status: "requires_payment_method",
        customer: "cus_x",
        ...params,
      }));
      const open = {
        id: "pi_save_card",
        status: "requires_payment_method",
        customer: "cus_x",
        setup_future_usage: null,
      };

      const given = await SavedCardsSvc.withCustomer(open, "cus_x", true);

      expect(stripeApi.updateIntent).toHaveBeenCalledWith("pi_save_card", {
        setup_future_usage: "on_session",
      });
      expect(given.setup_future_usage).toBe("on_session");
    });
  });

  describe("GET /payments/cards", () => {
    it("needs a sign-in", async () => {
      expect((await request(app).get("/api/v1/payments/cards")).status).toBe(
        401,
      );
    });

    it("is empty for someone who never paid, and makes no customer", async () => {
      const u = await person();
      const res = await request(app)
        .get("/api/v1/payments/cards")
        .set("Authorization", auth(u));

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
      expect(stripeApi.createCustomer).not.toHaveBeenCalled();
      expect(stripeApi.listMethods).not.toHaveBeenCalled();
    });

    it("lists brand, last 4 digits and expiry, a card saved twice once", async () => {
      const u = await person(`cus_list_${run}`);
      stripeApi.listMethods.mockResolvedValue({
        data: [
          card("pm_new", `cus_list_${run}`, "fp_a"),
          card("pm_other", `cus_list_${run}`, "fp_b", "0005"),
          card("pm_old_copy", `cus_list_${run}`, "fp_a"),
        ],
      });

      const res = await request(app)
        .get("/api/v1/payments/cards")
        .set("Authorization", auth(u));

      expect(res.status).toBe(200);
      expect(stripeApi.listMethods).toHaveBeenCalledWith(`cus_list_${run}`, {
        type: "card",
        limit: 20,
      });
      expect(res.body.data).toEqual([
        {
          id: "pm_new",
          brand: "visa",
          last4: "4242",
          expMonth: 12,
          expYear: 2030,
        },
        {
          id: "pm_other",
          brand: "visa",
          last4: "0005",
          expMonth: 12,
          expYear: 2030,
        },
      ]);
    });
  });

  it("passes explicit save-card consent through the booking intent route", async () => {
    const u = await person(`cus_route_${run}`);
    const create = vi
      .spyOn(PaymentSvc, "createPaymentIntent")
      .mockResolvedValue({
        clientSecret: "pi_test_secret",
        paymentIntentId: "pi_test",
        amount: 1000,
        currency: "PHP",
      });
    try {
      const response = await request(app)
        .post("/api/v1/payments/create-intent")
        .set("Authorization", auth(u))
        .send({
          bookingId: "00000000-0000-4000-8000-000000000001",
          saveCard: true,
        });

      expect(response.status).toBe(200);
      expect(create).toHaveBeenCalledOnce();
      expect(create.mock.calls[0]?.[0]).toEqual({
        bookingId: "00000000-0000-4000-8000-000000000001",
        saveCard: true,
      });
      expect(create.mock.calls[0]?.[1].userId).toBe(u.id);
    } finally {
      create.mockRestore();
    }
  });

  describe("DELETE /payments/cards/:id", () => {
    const remove = (u: Person, id: string) =>
      request(app)
        .delete(`/api/v1/payments/cards/${id}`)
        .set("Authorization", auth(u));

    it("removes the caller's card, and any copy of it", async () => {
      const u = await person(`cus_mine_${run}`);
      stripeApi.retrieveMethod.mockResolvedValue(
        card("pm_mine", `cus_mine_${run}`, "fp_m"),
      );
      stripeApi.listMethods.mockResolvedValue({
        data: [
          card("pm_mine", `cus_mine_${run}`, "fp_m"),
          card("pm_mine_copy", `cus_mine_${run}`, "fp_m"),
          card("pm_keep", `cus_mine_${run}`, "fp_k"),
        ],
      });

      const res = await remove(u, "pm_mine");

      expect(res.status).toBe(200);
      expect(stripeApi.detach.mock.calls.map(([id]) => id)).toEqual([
        "pm_mine",
        "pm_mine_copy",
      ]);
    });

    it("answers 404 for someone else's card, and leaves it", async () => {
      const u = await person(`cus_me_${run}`);
      stripeApi.retrieveMethod.mockResolvedValue(
        card("pm_theirs", `cus_them_${run}`, "fp_t"),
      );

      expect((await remove(u, "pm_theirs")).status).toBe(404);
      expect(stripeApi.detach).not.toHaveBeenCalled();
    });

    it("answers 404 for a card that doesn't exist, or with no saved cards", async () => {
      const u = await person(`cus_none_${run}`);
      stripeApi.retrieveMethod.mockRejectedValue(new Error("No such"));
      expect((await remove(u, "pm_gone")).status).toBe(404);

      const never = await person();
      expect((await remove(never, "pm_gone")).status).toBe(404);
      expect(stripeApi.detach).not.toHaveBeenCalled();
    });

    it("refuses what isn't a card id", async () => {
      const u = await person(`cus_bad_${run}`);
      expect((await remove(u, "cus_not_a_card")).status).toBe(400);
      expect(stripeApi.retrieveMethod).not.toHaveBeenCalled();
    });
  });
});
