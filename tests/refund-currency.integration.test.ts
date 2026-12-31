import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "./setup";
import { prisma } from "../src/utils/prisma";

/**
 * A refund is sent in the currency its booking was charged in. Yen has no
 * cents: 10,000 sent as pesos asked Stripe for 1,000,000 yen, which it refuses.
 */
const refundsCreate = vi.hoisted(() => vi.fn());
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { cancel: vi.fn(), create: vi.fn(), retrieve: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
    refunds = { create: refundsCreate };
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));
vi.mock("../src/utils/emails/cancellation", () => ({
  sendBookingCancelledEmail: vi.fn().mockResolvedValue(true),
}));

import BookingSvc from "../src/modules/booking/booking.service";
import PaymentRepo from "../src/modules/payment/payment.repository";
import PaymentDisputeSvc from "../src/modules/payment/payment-dispute.service";
import { queueRefund } from "../src/modules/refund/refund-outbox";
import { Prisma } from "@prisma/client";

describe("the currency of a refund (database)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  let owner = "";
  let client = "";
  const places: string[] = [];
  const assets: string[] = [];

  const eventIn = async (country: string, currency: string) => {
    const place = await prisma.place.create({
      data: {
        creatorId: owner,
        name: `Hall ${country} ${run}`,
        city: "City",
        country,
        addressLine: "1-1",
        lat: 35.68,
        lng: 139.76,
      },
    });
    places.push(place.id);
    const startAt = new Date(Date.now() + 90 * 86_400_000);
    const endAt = new Date(startAt.getTime() + 4 * 3_600_000);
    const event = await prisma.event.create({
      data: {
        clientId: client,
        organizerId: owner,
        placeId: place.id,
        name: `Event ${country} ${run}`,
        description: "x",
        eventCategory: "corporate",
        startAt,
        endAt,
        guestCount: 5,
        totalAmount: 10000,
      },
    });
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: client,
        guestCount: 5,
        totalAmount: 10000,
        status: "confirmed",
        startAt,
        endAt,
      },
    });
    const intent = `pi_cur_${run}_${currency}`;
    await PaymentRepo.createPayment({
      bookingId: booking.id,
      amount: 10000,
      currency,
      method: "stripe",
      paymentType: "full",
      paymentStatus: "paid",
      transactionId: intent,
      paidAt: new Date(),
    });
    return { bookingId: booking.id, intent };
  };

  beforeAll(async () => {
    const person = async (tag: string) =>
      (
        await prisma.user.create({
          data: {
            email: `cur_${tag}_${run}@test.com`,
            password: "pw",
            name: tag,
          },
        })
      ).id;
    owner = await person("owner");
    client = await person("client");
    refundsCreate.mockImplementation(async () => ({
      id: `re_cur_${Math.random().toString(36).slice(2)}`,
      status: "succeeded",
    }));
  });
  afterAll(async () => {
    const invoice = { payerId: client };
    await prisma.paymentDispute.deleteMany({
      where: { stripeDisputeId: `dp_${run}` },
    });
    await prisma.refund.deleteMany({
      where: {
        OR: [
          { booking: { userId: client } },
          { assetBooking: { userId: client } },
        ],
      },
    });
    await prisma.payment.deleteMany({ where: { invoice } });
    await prisma.invoiceItem.deleteMany({ where: { invoice } });
    await prisma.invoice.deleteMany({ where: invoice });
    await prisma.booking.deleteMany({ where: { userId: client } });
    await prisma.event.deleteMany({ where: { clientId: client } });
    await prisma.place.deleteMany({ where: { id: { in: places } } });
    await prisma.assetBooking.deleteMany({ where: { userId: client } });
    await prisma.asset.deleteMany({ where: { id: { in: assets } } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, client] } } });
  });

  it.each([
    ["Japan", "JPY", 10_000],
    ["Philippines", "PHP", 1_000_000],
  ])(
    "cancelling an event in %s refunds it in %s",
    async (country, cur, sent) => {
      const b = await eventIn(country, cur);

      const { refunds } = await BookingSvc.cancelWithRefunds(
        b.bookingId,
        client,
      );

      expect(refunds.map((r) => [r.currency, r.amount.toNumber()])).toEqual([
        [cur, 10000],
      ]);
      const call = refundsCreate.mock.calls.find(
        ([a]) => a.payment_intent === b.intent,
      );
      expect(call?.[0].amount).toBe(sent);
    },
  );

  it("knows a gear booking in Japan was charged in yen", async () => {
    const asset = await prisma.asset.create({
      data: {
        ownerId: owner,
        category: "lighting",
        name: `Lights ${run}`,
        description: "x",
        price: 5000,
        billingRate: "daily",
        country: "Japan",
        currency: "JPY",
      },
    });
    assets.push(asset.id);
    const gear = await prisma.assetBooking.create({
      data: {
        assetId: asset.id,
        userId: client,
        startDate: new Date(Date.now() + 5 * 86_400_000),
        endDate: new Date(Date.now() + 6 * 86_400_000),
        status: "confirmed",
        paymentStatus: "paid",
        totalAmount: 5000,
      },
    });
    const refund = await prisma.$transaction((tx) =>
      queueRefund(tx, {
        target: { assetBookingId: gear.id },
        intent: `pi_cur_${run}_gear`,
        amount: new Prisma.Decimal(5000),
        reason: "test",
      }),
    );
    expect(refund.currency).toBe("JPY");
  });

  it("records a chargeback in yen at its real amount", async () => {
    const record = await PaymentDisputeSvc.recordFromStripe({
      id: `dp_${run}`,
      amount: 10000,
      currency: "jpy",
      charge: "ch_1",
      payment_intent: null,
      reason: "general",
      status: "needs_response",
    } as never);
    expect(record.amount.toNumber()).toBe(10000);
  });
});
