import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from "vitest";

const stripeApi = vi.hoisted(() => ({
  create: vi.fn(),
  retrieve: vi.fn(),
  createCustomer: vi.fn(),
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = {
      create: stripeApi.create,
      retrieve: stripeApi.retrieve,
      cancel: vi.fn(),
    };
    refunds = { create: vi.fn() };
    customers = { create: stripeApi.createCustomer };
  },
}));

import request from "supertest";
import type { SystemRole } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import { bookingCache } from "../src/utils/cache-namespaces";
import PaymentSvc from "../src/modules/payment/payment.service";

/**
 * What a booking's payment is for, how much and in which currency comes from
 * the server: the booking's total less what is paid, in the currency of the
 * country where it happens (api#559).
 */
describe("booking payments follow the total (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let client: Person, host: Person, stranger: Person;
  const ev = { ph: "", jp: "" };
  const bk = { ph: "", jp: "" };
  let japanPlaceId = "";
  let assetId = "",
    usdAssetId = "",
    serviceId = "";
  const items = { asset: "", usdAsset: "", service: "" };
  const day = 86_400_000;
  const startAt = new Date(Date.now() + 10 * day);
  const endAt = new Date(startAt.getTime() + day);
  let attention: ReturnType<typeof vi.spyOn>;

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `paytotal_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const call = (u: Person, path: string, body: object) =>
    request(app)
      .post(`/api/v1${path}`)
      .set(
        "Authorization",
        `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`,
      )
      .send(body);
  const startPay = (u: Person, body: object) =>
    call(u, "/payments/create-intent", body);
  const balance = (u: Person, bookingId: string) =>
    request(app)
      .get(`/api/v1/payments/booking/${bookingId}/balance`)
      .set(
        "Authorization",
        `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`,
      );
  const intent = (bookingId: string, amount: number, currency = "php") => ({
    id: `pi_${run}_${amount}_${currency}`,
    status: "succeeded",
    amount,
    currency,
    metadata: { bookingId },
  });
  const status = async (id: string) =>
    (await prisma.booking.findUniqueOrThrow({ where: { id } })).status;
  const flagged = () =>
    attention.mock.calls.some((c) =>
      String(c[0]).includes("PAYMENT-ATTENTION"),
    );

  const makeEvent = async (placeId?: string) => {
    const event = await prisma.event.create({
      data: {
        clientId: client.id,
        organizerId: host.id,
        name: `Pay ${run}`,
        description: "d",
        eventCategory: "other",
        startAt,
        endAt,
        guestCount: 2,
        totalAmount: 100,
        ...(placeId ? { placeId } : {}),
      },
    });
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: client.id,
        guestCount: 2,
        totalAmount: 100,
        status: "pending",
        startAt,
        endAt,
        ticketCode: `BKG-P${run}${placeId ? "J" : "P"}`,
      },
    });
    return [event.id, booking.id] as const;
  };

  const clearPayments = async (bookingIds: string[]) => {
    const invoiceItems = await prisma.invoiceItem.findMany({
      where: { sourceType: "booking", sourceId: { in: bookingIds } },
      select: { invoiceId: true },
    });
    const invoiceIds = invoiceItems.map((i) => i.invoiceId);
    const itemBookings = {
      OR: [
        { assetBookingId: { in: [items.asset, items.usdAsset] } },
        { serviceBookingId: items.service },
      ],
    };
    await prisma.refund.deleteMany({ where: itemBookings });
    await prisma.payment.deleteMany({
      where: { OR: [{ invoiceId: { in: invoiceIds } }, itemBookings] },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
  };

  beforeAll(async () => {
    client = await makeUser("client");
    host = await makeUser("host");
    stranger = await makeUser("stranger");
    japanPlaceId = (
      await prisma.place.create({
        data: {
          creatorId: host.id,
          name: `Tokyo hall ${run}`,
          city: "Tokyo",
          country: "Japan",
          addressLine: "1-1",
          lat: 35.68,
          lng: 139.76,
        },
      })
    ).id;
    [ev.ph, bk.ph] = await makeEvent();
    [ev.jp, bk.jp] = await makeEvent(japanPlaceId);
    const listing = {
      ownerId: host.id,
      name: `Listing ${run}`,
      description: "d",
      price: 100,
      billingRate: "daily" as const,
    };
    assetId = (
      await prisma.asset.create({
        data: {
          ...listing,
          category: "other",
          currency: "PHP",
          country: "Philippines",
        },
      })
    ).id;
    usdAssetId = (
      await prisma.asset.create({
        data: {
          ...listing,
          category: "other",
          currency: "USD",
          country: "Philippines",
        },
      })
    ).id;
    serviceId = (
      await prisma.service.create({
        data: {
          ...listing,
          category: "design",
          currency: "PHP",
          country: "Philippines",
        },
      })
    ).id;
    const gear = (id: string) =>
      prisma.assetBooking.create({
        data: {
          assetId: id,
          userId: client.id,
          startDate: startAt,
          endDate: endAt,
          totalAmount: 100,
        },
      });
    items.asset = (await gear(assetId)).id;
    items.usdAsset = (await gear(usdAssetId)).id;
    items.service = (
      await prisma.serviceBooking.create({
        data: {
          serviceId,
          userId: client.id,
          scheduledDate: startAt,
          location: "Manila",
          totalAmount: 100,
        },
      })
    ).id;
  });

  let customers = 0;
  beforeEach(async () => {
    stripeApi.create.mockReset();
    stripeApi.retrieve.mockReset();
    // A new Stripe customer for whoever pays first (api#879).
    stripeApi.createCustomer.mockReset();
    stripeApi.createCustomer.mockImplementation(async () => ({
      id: `cus_${run}_${customers++}`,
    }));
    // Stripe remembers the intents it made: a second start asks it about the
    // first one before making another (api#562).
    const made = new Map<string, Record<string, unknown>>();
    stripeApi.create.mockImplementation(async (params: { amount: number }) => {
      const intent = {
        id: `pi_new_${params.amount}`,
        client_secret: "cs_1",
        status: "requires_payment_method",
        ...params,
      };
      made.set(intent.id, intent);
      return intent;
    });
    stripeApi.retrieve.mockImplementation(async (id: string) => made.get(id));
    attention?.mockRestore();
    attention = vi.spyOn(console, "error").mockImplementation(() => {});
    await clearPayments([bk.ph, bk.jp]);
    await prisma.booking.updateMany({
      where: { id: { in: [bk.ph, bk.jp] } },
      data: {
        status: "pending",
        stripePaymentId: null,
        openPaymentIntentId: null,
      },
    });
    await prisma.assetBooking.updateMany({
      where: { id: { in: [items.asset, items.usdAsset] } },
      data: {
        status: "pending",
        paymentStatus: "pending",
        paymentTransactionId: null,
        stripePaymentId: null,
      },
    });
    await prisma.serviceBooking.updateMany({
      where: { id: items.service },
      data: {
        status: "pending",
        paymentStatus: "pending",
        paymentTransactionId: null,
        stripePaymentId: null,
      },
    });
    await bookingCache.invalidateAll();
  });

  afterAll(async () => {
    attention?.mockRestore();
    await clearPayments([bk.ph, bk.jp]);
    await prisma.assetBooking.deleteMany({
      where: { assetId: { in: [assetId, usdAssetId] } },
    });
    await prisma.serviceBooking.deleteMany({ where: { serviceId } });
    await prisma.asset.deleteMany({
      where: { id: { in: [assetId, usdAssetId] } },
    });
    await prisma.service.deleteMany({ where: { id: serviceId } });
    await prisma.booking.deleteMany({ where: { id: { in: [bk.ph, bk.jp] } } });
    await prisma.event.deleteMany({ where: { id: { in: [ev.ph, ev.jp] } } });
    await prisma.place.deleteMany({ where: { id: japanPlaceId } });
    await prisma.user.deleteMany({
      where: { id: { in: [client.id, host.id, stranger.id] } },
    });
  });

  describe("starting a payment", () => {
    it("is refused for someone else's booking", async () => {
      // api#899: answered as if the booking didn't exist.
      const res = await startPay(stranger, { bookingId: bk.ph, amount: 100 });
      expect(res.status).toBe(404);
      expect(stripeApi.create).not.toHaveBeenCalled();
    });

    it("refuses an amount that is not what is left to pay", async () => {
      const res = await startPay(client, { bookingId: bk.ph, amount: 1 });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("AMOUNT_MISMATCH");
      expect(stripeApi.create).not.toHaveBeenCalled();
    });

    it("charges the server's amount, in the country's currency", async () => {
      const res = await startPay(client, { bookingId: bk.ph, amount: 100 });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        clientSecret: "cs_1",
        amount: 100,
        currency: "PHP",
      });
      const [params, options] = stripeApi.create.mock.calls[0];
      expect(params).toMatchObject({
        amount: 10_000,
        currency: "php",
        metadata: { bookingId: bk.ph },
      });
      expect(options?.idempotencyKey).toEqual(expect.any(String));
    });

    it("is made for the payer's Stripe customer, so the card can be saved (api#879)", async () => {
      stripeApi.createCustomer.mockResolvedValueOnce({ id: `cus_${run}` });
      await prisma.user.update({
        where: { id: client.id },
        data: { stripeCustomerId: null },
      });

      const res = await startPay(client, { bookingId: bk.ph, amount: 100 });

      expect(res.status).toBe(200);
      const [params] = stripeApi.create.mock.calls[0];
      expect(params.customer).toBe(`cus_${run}`);
      const payer = await prisma.user.findUniqueOrThrow({
        where: { id: client.id },
        select: { stripeCustomerId: true },
      });
      expect(payer.stripeCustomerId).toBe(`cus_${run}`);
      // A refused payment makes no customer.
      stripeApi.createCustomer.mockClear();
      await prisma.user.update({
        where: { id: stranger.id },
        data: { stripeCustomerId: null },
      });
      await startPay(stranger, { bookingId: bk.ph, amount: 100 });
      expect(stripeApi.createCustomer).not.toHaveBeenCalled();
    });

    it("works without an amount, and refuses another currency", async () => {
      expect((await startPay(client, { bookingId: bk.ph })).status).toBe(200);
      const res = await startPay(client, {
        bookingId: bk.ph,
        amount: 100,
        currency: "USD",
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("AMOUNT_MISMATCH");
    });

    it("an event in Japan is charged in yen, in whole yen", async () => {
      const res = await startPay(client, {
        bookingId: bk.jp,
        amount: 100,
        currency: "JPY",
      });
      expect(res.status).toBe(200);
      expect(stripeApi.create.mock.calls[0][0]).toMatchObject({
        amount: 100,
        currency: "jpy",
      });
      expect(res.body.data).toMatchObject({ amount: 100, currency: "JPY" });
    });

    it("asks only for what is left after an earlier payment", async () => {
      await PaymentSvc.createPayment({
        bookingId: bk.ph,
        amount: 40,
        currency: "PHP",
        method: "stripe",
        paymentType: "deposit",
        paymentStatus: "paid",
        transactionId: `pi_dep_${run}`,
      });
      await bookingCache.invalidateAll();
      expect(
        (await startPay(client, { bookingId: bk.ph, amount: 100 })).status,
      ).toBe(409);
      const res = await startPay(client, { bookingId: bk.ph, amount: 60 });
      expect(res.status).toBe(200);
      expect(stripeApi.create.mock.calls[0][0].amount).toBe(6_000);
      expect(res.body.data).toMatchObject({ amount: 60, currency: "PHP" });
    });

    it("is refused for a booking that is no longer open", async () => {
      await prisma.booking.update({
        where: { id: bk.ph },
        data: { status: "confirmed" },
      });
      await bookingCache.invalidateAll();
      const res = await startPay(client, { bookingId: bk.ph, amount: 100 });
      expect(res.status).toBe(409);
      expect(stripeApi.create).not.toHaveBeenCalled();
    });

    it("gear priced in another currency than its country's can't be paid", async () => {
      const res = await startPay(client, {
        bookingId: items.usdAsset,
        amount: 100,
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("CURRENCY_MISMATCH");
      expect(stripeApi.create).not.toHaveBeenCalled();
    });

    it("gear and services are charged their total, for their owner only", async () => {
      for (const id of [items.asset, items.service]) {
        expect(
          (await startPay(stranger, { bookingId: id, amount: 100 })).status,
        ).toBe(404);
        expect(
          (await startPay(client, { bookingId: id, amount: 5 })).status,
        ).toBe(409);
        const ok = await startPay(client, {
          bookingId: id,
          amount: 100,
          currency: "php",
        });
        expect(ok.status).toBe(200);
      }
      expect(stripeApi.create).toHaveBeenCalledTimes(2);
      for (const [params] of stripeApi.create.mock.calls) {
        expect(params).toMatchObject({ amount: 10_000, currency: "php" });
      }
    });

    it("a booking that doesn't exist is not found", async () => {
      const res = await startPay(client, {
        bookingId: "00000000-0000-4000-8000-000000000000",
        amount: 100,
      });
      expect(res.status).toBe(404);
    });
  });

  describe("the balance", () => {
    it("shows what is left after an earlier payment, which is what is charged", async () => {
      await PaymentSvc.createPayment({
        bookingId: bk.ph,
        amount: 40,
        currency: "PHP",
        method: "stripe",
        paymentType: "deposit",
        paymentStatus: "paid",
        transactionId: `pi_bal_${run}`,
      });
      const res = await balance(client, bk.ph);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        totalAmount: 100,
        paidAmount: 40,
        remainingBalance: 60,
        currency: "PHP",
        payable: true,
      });
      const pay = await startPay(client, { bookingId: bk.ph });
      expect(pay.body.data.amount).toBe(60);
    });

    it("is in the currency of the event's country", async () => {
      const res = await balance(client, bk.jp);
      expect(res.body.data).toMatchObject({
        remainingBalance: 100,
        currency: "JPY",
      });
    });

    it("says a booking that is no longer open can't be paid", async () => {
      await prisma.booking.update({
        where: { id: bk.ph },
        data: { status: "confirmed" },
      });
      const res = await balance(client, bk.ph);
      expect(res.status).toBe(200);
      expect(res.body.data.payable).toBe(false);
    });

    it("covers gear and services, for their owner only", async () => {
      for (const id of [items.asset, items.service]) {
        const mine = await balance(client, id);
        expect(mine.status).toBe(200);
        expect(mine.body.data).toEqual({
          totalAmount: 100,
          paidAmount: 0,
          remainingBalance: 100,
          currency: "PHP",
          payable: true,
        });
        expect((await balance(stranger, id)).status).toBe(404);
      }
    });

    it("is not found for someone else's booking", async () => {
      expect((await balance(stranger, bk.ph)).status).toBe(404);
    });
  });

  describe("confirming a payment", () => {
    const confirm = (id: string, pi: string) =>
      call(client, `/bookings/${id}/confirm`, {
        transactionId: pi,
        method: "stripe",
        amount: 100,
      });

    it("a payment short of the total is kept but doesn't confirm the booking", async () => {
      const pi = intent(bk.ph, 100);
      stripeApi.retrieve.mockResolvedValue(pi);
      const res = await confirm(bk.ph, pi.id);
      expect(res.status).toBe(400);
      expect(await status(bk.ph)).toBe("pending");
      const recorded = await prisma.payment.findUnique({
        where: { providerReference: pi.id },
      });
      expect(recorded?.status).toBe("paid");
      expect(recorded?.amount.toNumber()).toBe(1);
      expect(flagged()).toBe(true);
    });

    describe("with a pending payment for the total", () => {
      const pending = () =>
        PaymentSvc.createPayment({
          bookingId: bk.ph,
          amount: 100,
          currency: "PHP",
          method: "stripe",
          paymentType: "full",
          paymentStatus: "pending",
        });

      it("a short payment leaves it pending and the booking unconfirmed", async () => {
        const open = await pending();
        const pi = intent(bk.ph, 100);
        stripeApi.retrieve.mockResolvedValue(pi);
        expect((await confirm(bk.ph, pi.id)).status).toBe(400);
        expect(await status(bk.ph)).toBe("pending");
        const still = await prisma.payment.findUniqueOrThrow({
          where: { id: open.id },
        });
        expect(still.status).toBe("pending");
      });

      it("a payment of the total confirms the booking", async () => {
        await pending();
        const pi = intent(bk.ph, 10_000);
        stripeApi.retrieve.mockResolvedValue(pi);
        expect((await confirm(bk.ph, pi.id)).status).toBe(200);
        expect(await status(bk.ph)).toBe("confirmed");
        expect(flagged()).toBe(false);
      });
    });

    it("a payment in another currency doesn't confirm it either", async () => {
      const pi = intent(bk.ph, 10_000, "usd");
      stripeApi.retrieve.mockResolvedValue(pi);
      expect((await confirm(bk.ph, pi.id)).status).toBe(400);
      expect(await status(bk.ph)).toBe("pending");
      expect(flagged()).toBe(true);
    });

    it("the webhook leaves a short payment unconfirmed, for a person", async () => {
      await (PaymentSvc as any).settleSucceededIntent(intent(bk.ph, 5_000));
      expect(await status(bk.ph)).toBe("pending");
      expect(flagged()).toBe(true);
    });

    it("the webhook confirms a payment that covers the total", async () => {
      await (PaymentSvc as any).settleSucceededIntent(intent(bk.ph, 10_000));
      expect(await status(bk.ph)).toBe("confirmed");
      expect(flagged()).toBe(false);
    });

    it("yen are read in whole yen", async () => {
      await (PaymentSvc as any).settleSucceededIntent(
        intent(bk.jp, 100, "jpy"),
      );
      expect(await status(bk.jp)).toBe("confirmed");
      const recorded = await prisma.payment.findUnique({
        where: { providerReference: `pi_${run}_100_jpy` },
      });
      expect(recorded?.amount.toNumber()).toBe(100);
    });

    it("gear paid in pesos for a price in dollars is refused", async () => {
      stripeApi.retrieve.mockResolvedValue(intent(items.usdAsset, 10_000));
      const res = await call(
        client,
        `/asset/bookings/${items.usdAsset}/confirm`,
        {
          transactionId: `pi_${run}_10000_php`,
          method: "stripe",
          amount: 100,
        },
      );
      expect(res.status).toBeGreaterThanOrEqual(400);
      const gear = await prisma.assetBooking.findUniqueOrThrow({
        where: { id: items.usdAsset },
      });
      expect(gear.paymentStatus).toBe("pending");
    });
  });
});
