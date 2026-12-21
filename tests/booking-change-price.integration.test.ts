import request from "supertest";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";

/**
 * api#851 through the real services and database, with Stripe played by a small
 * in-memory account: what a booking was bought at survives a price rise, a
 * change is charged once and only applied when paid, and the refund, the payout
 * and the breakdown all follow the prices that were accepted.
 */
const stripeState = vi.hoisted(() => ({
  intents: new Map<
    string,
    {
      id: string;
      amount: number;
      currency: string;
      status: string;
      client_secret: string;
      metadata: Record<string, string>;
    }
  >(),
  keys: new Map<string, string>(),
  charges: new Map<string, { amount: number; refunded: number }>(),
  refunds: [] as { id: string; payment_intent: string; amount: number }[],
  n: 0,
}));
const stripeApi = vi.hoisted(() => ({
  paymentIntents: {
    create: async (
      a: { amount: number; currency: string; metadata: Record<string, string> },
      o?: { idempotencyKey?: string },
    ) => {
      const s = stripeState;
      const known = o?.idempotencyKey && s.keys.get(o.idempotencyKey);
      if (known) return s.intents.get(known);
      const id = `pi_change_${Date.now()}_${++s.n}`;
      const pi = {
        id,
        amount: a.amount,
        currency: a.currency,
        status: "requires_payment_method",
        client_secret: `${id}_secret`,
        metadata: a.metadata,
      };
      s.intents.set(id, pi);
      if (o?.idempotencyKey) s.keys.set(o.idempotencyKey, id);
      return pi;
    },
    retrieve: async (id: string) => stripeState.intents.get(id),
    cancel: async (id: string) => {
      const pi = stripeState.intents.get(id)!;
      if (pi.status === "succeeded") throw new Error("already succeeded");
      pi.status = "canceled";
      return pi;
    },
  },
  refunds: {
    create: async (
      a: { payment_intent: string; amount?: number },
      o?: { idempotencyKey?: string },
    ) => {
      const s = stripeState;
      const known =
        o?.idempotencyKey && s.keys.get(`refund:${o.idempotencyKey}`);
      if (known) return { id: known, status: "succeeded" };
      const charge = s.charges.get(a.payment_intent);
      if (!charge) throw new Error("No such charge");
      const amount = a.amount ?? charge.amount - charge.refunded;
      if (amount > charge.amount - charge.refunded)
        throw new Error("Refund amount is greater than unrefunded amount");
      charge.refunded += amount;
      const id = `re_change_${Date.now()}_${++s.n}`;
      s.refunds.push({ id, payment_intent: a.payment_intent, amount });
      if (o?.idempotencyKey) s.keys.set(`refund:${o.idempotencyKey}`, id);
      return { id, status: "succeeded", amount };
    },
  },
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = stripeApi.paymentIntents;
    refunds = stripeApi.refunds;
    checkout = { sessions: { create: vi.fn(), expire: vi.fn() } };
    transfers = { create: vi.fn(), createReversal: vi.fn(), list: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const app = (await import("../src/app")).default;
const Edits = (
  await import("../src/modules/booking-edit-request/booking-edit-request.service")
).default;
const Assets = (
  await import("../src/modules/asset-booking/asset-booking.service")
).default;
const Services = (
  await import("../src/modules/service-booking/service-booking.service")
).default;
const Bookings = (await import("../src/modules/booking/booking.service"))
  .default;
const Payments = (await import("../src/modules/payment/payment.service"))
  .default;
const Payouts = (await import("../src/modules/payout/payout.service")).default;
const PaymentRepo = (await import("../src/modules/payment/payment.repository"))
  .default;

describe("booking changes keep accepted prices (api#851)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const DAY = 86_400_000;
  const base = Math.floor(Date.now() / DAY) * DAY + 60 * DAY;
  const at = (d: number) => new Date(base + d * DAY).toISOString();
  let foxer = "";
  let guest = "";
  let other = "";
  let policy = "";
  let slot = 0;

  const makeUser = async (name: string) =>
    (
      await prisma.user.create({
        data: {
          email: `change-${name}-${run}@test.com`,
          username: `change_${name}_${run}`,
          password: "pw",
          name: `Change ${name}`,
          isEmailVerified: true,
        },
      })
    ).id;

  const makeAsset = (price = 1000) =>
    prisma.asset.create({
      data: {
        ownerId: foxer,
        category: "equipment",
        name: `Gear ${run}`,
        description: "Gear",
        quantity: 5,
        price,
        billingRate: "daily",
        status: "available",
        cancellationPolicyId: policy,
      },
    });

  /** The booking's own card payment, as its success page records it. */
  const pay = async (kind: "asset" | "service" | "booking", id: string) => {
    const intent = `pi_own_${run}_${++stripeState.n}`;
    if (kind === "booking") {
      const b = await prisma.booking.findUniqueOrThrow({ where: { id } });
      stripeState.charges.set(intent, {
        amount: b.totalAmount.mul(100).toNumber(),
        refunded: 0,
      });
      const [open] = await PaymentRepo.getBookingPayments(id);
      await prisma.payment.update({
        where: { id: open.id },
        data: { status: "paid", providerReference: intent, paidAt: new Date() },
      });
      await prisma.booking.update({
        where: { id },
        data: { status: "confirmed", stripePaymentId: intent },
      });
      return intent;
    }
    const data = {
      status: "confirmed" as const,
      paymentStatus: "paid" as const,
      paymentTransactionId: intent,
    };
    const b =
      kind === "asset"
        ? await prisma.assetBooking.update({ where: { id }, data })
        : await prisma.serviceBooking.update({ where: { id }, data });
    stripeState.charges.set(intent, {
      amount: b.totalAmount.mul(100).toNumber(),
      refunded: 0,
    });
    await prisma.payment.create({
      data: {
        ...(kind === "asset"
          ? { assetBookingId: id }
          : { serviceBookingId: id }),
        amount: b.totalAmount,
        method: "stripe",
        providerReference: intent,
        status: "paid",
        paidAt: new Date(),
      },
    });
    return intent;
  };

  /** The citizen pays a change's difference at Stripe. */
  const payChange = (intent: string) => {
    const pi = stripeState.intents.get(intent)!;
    pi.status = "succeeded";
    stripeState.charges.set(intent, { amount: pi.amount, refunded: 0 });
  };

  /** Two units for two days, bought at 1,000 a day: 4,000 + 5%. */
  const bookedGear = async () => {
    const asset = await makeAsset();
    const from = (slot += 10);
    const booking = await Assets.create({
      assetId: asset.id,
      userId: guest,
      startDate: at(from),
      endDate: at(from + 2),
      quantity: 2,
      fulfillmentType: "pickup",
    });
    const intent = await pay("asset", booking.id);
    return { asset, booking, from, intent };
  };
  const ask = (
    bookingKind: "asset" | "service" | "booking",
    bookingId: string,
    change: object,
  ) =>
    Edits.create({ bookingKind, bookingId, requestedById: guest, ...change });
  const gearRow = (id: string) =>
    prisma.assetBooking.findUniqueOrThrow({
      where: { id },
      include: { priceLines: { orderBy: { createdAt: "asc" } } },
    });

  beforeAll(async () => {
    foxer = await makeUser("foxer");
    guest = await makeUser("guest");
    other = await makeUser("other");
    policy = (
      await prisma.cancellationPolicy.create({
        data: {
          name: `Half back ${run}`,
          rules: { create: [{ hoursBeforeEvent: 0, refundPercent: 50 }] },
        },
      })
    ).id;
  });
  beforeEach(() => {
    stripeState.refunds.length = 0;
  });

  afterAll(async () => {
    const mine = { userId: guest };
    const events = await prisma.event.findMany({
      where: { clientId: guest },
      select: { id: true },
    });
    const eventId = { in: events.map((e) => e.id) };
    await prisma.payout.deleteMany({ where: { providerId: foxer } });
    await prisma.refund.deleteMany({
      where: {
        OR: [
          { assetBooking: mine },
          { serviceBooking: mine },
          { booking: mine },
        ],
      },
    });
    await prisma.payment.deleteMany({
      where: {
        OR: [
          { assetBooking: mine },
          { serviceBooking: mine },
          { invoice: { payerId: guest } },
        ],
      },
    });
    await prisma.invoice.deleteMany({ where: { payerId: guest } });
    await prisma.bookingEditRequest.deleteMany({
      where: { requestedById: guest },
    });
    await prisma.assetBooking.deleteMany({ where: mine });
    await prisma.serviceBooking.deleteMany({ where: mine });
    await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: mine });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.asset.deleteMany({ where: { ownerId: foxer } });
    await prisma.service.deleteMany({ where: { ownerId: foxer } });
    await prisma.venue.deleteMany({ where: { mayorId: foxer } });
    await prisma.cancellationPolicy.deleteMany({ where: { id: policy } });
    await prisma.auditLog.deleteMany({
      where: { actorId: { in: [foxer, guest, other] } },
    });
    await prisma.user.deleteMany({
      where: { id: { in: [foxer, guest, other] } },
    });
  });

  it("stores what was agreed with a new gear booking", async () => {
    const { booking } = await bookedGear();
    const row = await gearRow(booking.id);
    expect(row.priceLines).toHaveLength(1);
    expect(row.priceLines[0]).toMatchObject({ kind: "original", item: "base" });
    expect(row.priceLines[0].units.toNumber()).toBe(4);
    expect(row.priceLines[0].totalAmount).toEqual(row.totalAmount);
  });

  it("charges only the added day after a price rise, and applies it once paid", async () => {
    const { asset, booking, from } = await bookedGear();
    await prisma.asset.update({
      where: { id: asset.id },
      data: { price: 1500 },
    });
    const change = { proposedEndDate: at(from + 3) };
    const quote = await Edits.preview({
      bookingKind: "asset",
      bookingId: booking.id,
      requestedById: guest,
      ...change,
    });
    expect(quote).toMatchObject({
      currentTotal: 4200,
      priceDelta: 3150,
      newTotal: 7350,
      paymentRequired: true,
    });

    const req = await ask("asset", booking.id, {
      ...change,
      quotedDelta: 3150,
    });
    // The price moves again: the quote that was accepted holds.
    await prisma.asset.update({
      where: { id: asset.id },
      data: { price: 5000 },
    });
    const approved = await Edits.approve(req.id, foxer);
    const intent = approved.deltaPaymentIntentId!;
    expect(stripeState.intents.get(intent)!.amount).toBe(315000);

    // Approved but unpaid: nothing about the booking has moved.
    let row = await gearRow(booking.id);
    expect(row.totalAmount.toNumber()).toBe(4200);
    expect(row.endDate.toISOString()).toBe(at(from + 2));
    await expect(Edits.confirmDeltaPayment(req.id, guest)).rejects.toThrow(
      /not completed/,
    );
    await expect(
      ask("asset", booking.id, { proposedQuantity: 3 }),
    ).rejects.toThrow(/waiting to be paid/);

    // The app, the webhook and the booking page all arrive together.
    payChange(intent);
    await Promise.all([
      Edits.confirmDeltaPayment(req.id, guest),
      Edits.settlePayment(req.id),
      Edits.getForBooking("asset", booking.id, guest),
    ]);
    row = await gearRow(booking.id);
    expect(row.totalAmount.toNumber()).toBe(7350);
    expect(row.platformFeeAmount.toNumber()).toBe(350);
    expect(row.endDate.toISOString()).toBe(at(from + 3));
    expect(row.priceLines.map((l) => l.kind)).toEqual(["original", "addition"]);
    expect(row.priceLines[0].totalAmount.toNumber()).toBe(4200);
    expect(
      await prisma.payment.count({ where: { providerReference: intent } }),
    ).toBe(1);
    expect(stripeState.refunds).toHaveLength(0);
  });

  it("pays the provider from the recorded fee, and not from either charge alone", async () => {
    const { booking, from } = await bookedGear();
    const req = await ask("asset", booking.id, {
      proposedEndDate: at(from + 3),
    });
    const { deltaPaymentIntentId } = await Edits.approve(req.id, foxer);
    payChange(deltaPaymentIntentId!);
    await Edits.settlePayment(req.id);
    await Payouts.createPayoutsForAssetBooking(booking.id);
    const payout = await prisma.payout.findFirstOrThrow({
      where: { sourceId: booking.id },
    });
    expect(payout.payoutAmount.toNumber()).toBe(6000);
    expect(payout.sourceChargeId).toBeNull();
  });

  it("refunds a removed unit at its accepted price and policy, then a cancellation from what is left", async () => {
    const { asset, booking, intent } = await bookedGear();
    await prisma.asset.update({
      where: { id: asset.id },
      data: { price: 9000 },
    });
    const req = await ask("asset", booking.id, { proposedQuantity: 1 });
    expect(req.priceDelta.toNumber()).toBe(-1050); // half of 2,100
    await Edits.approve(req.id, foxer);
    let row = await gearRow(booking.id);
    expect(row.quantity).toBe(1);
    expect(row.totalAmount.toNumber()).toBe(3150);
    expect(row.platformFeeAmount.toNumber()).toBe(150);
    expect(stripeState.refunds).toMatchObject([
      { payment_intent: intent, amount: 105000 },
    ]);

    await Assets.cancelWithRefund(booking.id, guest);
    row = await gearRow(booking.id);
    expect(row.status).toBe("cancelled");
    // In all 2,100: what cancelling the whole 4,200 at 50% gives back.
    expect(stripeState.refunds[1]).toMatchObject({ amount: 105000 });
  });

  it("refunds a cancelled booking across its own payment and the change's", async () => {
    const { booking, from, intent } = await bookedGear();
    const req = await ask("asset", booking.id, {
      proposedEndDate: at(from + 3),
    });
    const { deltaPaymentIntentId } = await Edits.approve(req.id, foxer);
    payChange(deltaPaymentIntentId!);
    await Edits.settlePayment(req.id);

    await Assets.providerCancel(booking.id, foxer, "Broken");
    expect(stripeState.refunds).toMatchObject([
      { payment_intent: deltaPaymentIntentId, amount: 210000 },
      { payment_intent: intent, amount: 420000 },
    ]);
    const failed = await prisma.refund.count({
      where: { assetBookingId: booking.id, status: "failed" },
    });
    expect(failed).toBe(0);
  });

  it("refunds a payment for a change whose booking was cancelled meanwhile", async () => {
    const { booking, from } = await bookedGear();
    const req = await ask("asset", booking.id, {
      proposedEndDate: at(from + 3),
    });
    const { deltaPaymentIntentId } = await Edits.approve(req.id, foxer);
    payChange(deltaPaymentIntentId!);
    await prisma.assetBooking.update({
      where: { id: booking.id },
      data: { status: "cancelled" },
    });
    await expect(Edits.settlePayment(req.id)).rejects.toThrow(/was refunded/);
    await expect(Edits.settlePayment(req.id)).rejects.toThrow(/refunded/);
    expect(stripeState.refunds).toHaveLength(1);
    expect(
      await prisma.refund.count({ where: { editRequestId: req.id } }),
    ).toBe(1);
    expect((await gearRow(booking.id)).totalAmount.toNumber()).toBe(4200);
  });

  it("ends an approved change nobody paid for, and lets the citizen withdraw one", async () => {
    const { booking, from } = await bookedGear();
    const change = { proposedEndDate: at(from + 3) };
    const first = await ask("asset", booking.id, change);
    const a = await Edits.approve(first.id, foxer);
    await prisma.bookingEditRequest.update({
      where: { id: first.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const second = await ask("asset", booking.id, change);
    expect(stripeState.intents.get(a.deltaPaymentIntentId!)!.status).toBe(
      "canceled",
    );
    const b = await Edits.approve(second.id, foxer);
    expect((await Edits.withdraw(second.id, guest)).status).toBe("withdrawn");
    expect(stripeState.intents.get(b.deltaPaymentIntentId!)!.status).toBe(
      "canceled",
    );
  });

  it("refuses a change on an unpaid booking, and one asked for at another price", async () => {
    const asset = await makeAsset();
    const from = (slot += 10);
    const unpaid = await Assets.create({
      assetId: asset.id,
      userId: guest,
      startDate: at(from),
      endDate: at(from + 1),
      quantity: 1,
      fulfillmentType: "pickup",
    });
    const change = { proposedEndDate: at(from + 2) };
    await expect(ask("asset", unpaid.id, change)).rejects.toMatchObject({
      code: "BOOKING_NOT_PAID",
    });
    await pay("asset", unpaid.id);
    await expect(
      ask("asset", unpaid.id, { ...change, quotedDelta: 1 }),
    ).rejects.toMatchObject({
      code: "PRICE_CHANGED",
      details: { quote: { priceDelta: 1050 } },
    });
  });

  it("refuses added days that someone else has booked", async () => {
    const { asset, booking, from } = await bookedGear();
    await Assets.create({
      assetId: asset.id,
      userId: guest,
      startDate: at(from + 2),
      endDate: at(from + 3),
      quantity: 4,
      fulfillmentType: "pickup",
    });
    await expect(
      ask("asset", booking.id, { proposedEndDate: at(from + 3) }),
    ).rejects.toMatchObject({ code: "AVAILABILITY_CONFLICT" });
  });

  it("keeps a voucher's discount on the original purchase only", async () => {
    const { booking, from } = await bookedGear();
    // As booked with 400 off: 3,600 + 5%.
    await prisma.bookingPriceLine.deleteMany({
      where: { assetBookingId: booking.id },
    });
    await prisma.assetBooking.update({
      where: { id: booking.id },
      data: { totalAmount: 3780, platformFeeAmount: 180, discountAmount: 400 },
    });
    const req = await ask("asset", booking.id, {
      proposedEndDate: at(from + 3),
    });
    expect(req.priceDelta.toNumber()).toBe(2100);
    // A booking made before the ledger gets its rows from its own totals.
    const [line] = (await gearRow(booking.id)).priceLines;
    expect(line.discountAmount.toNumber()).toBe(400);
    expect(line.estimated).toBe(false);
    const { deltaPaymentIntentId } = await Edits.approve(req.id, foxer);
    payChange(deltaPaymentIntentId!);
    await Edits.settlePayment(req.id);
    expect((await gearRow(booking.id)).discountAmount.toNumber()).toBe(400);
  });

  it("never prices a service again for its guest count, and charges an added day", async () => {
    const service = await prisma.service.create({
      data: {
        ownerId: foxer,
        category: "entertainment",
        name: `Act ${run}`,
        description: "Act",
        price: 2000,
        billingRate: "daily",
        status: "available",
      },
    });
    const from = (slot += 10);
    const booking = await Services.create({
      serviceId: service.id,
      userId: guest,
      scheduledDate: at(from),
      endDate: at(from + 1),
      guestCount: 10,
      location: "Manila",
    });
    await pay("service", booking.id);
    await prisma.service.update({
      where: { id: service.id },
      data: { price: 3000 },
    });
    const guests = await ask("service", booking.id, { proposedGuestCount: 50 });
    expect(guests.priceDelta.toNumber()).toBe(0);
    expect((await Edits.approve(guests.id, foxer)).appliedAt).not.toBeNull();
    const longer = await ask("service", booking.id, {
      proposedEndDate: at(from + 2),
    });
    expect(longer.priceDelta.toNumber()).toBe(3150);
  });

  describe("direct venue bookings", () => {
    /** Two days at 10,000 for 100 guests, 5% + 100 fixed. */
    const bookedHall = async () => {
      const venue = await prisma.venue.create({
        data: {
          mayorId: foxer,
          category: "indoor",
          name: `Hall ${run} ${slot}`,
          description: "Hall",
          capacity: 100,
          price: 10000,
          extraGuestRate: 50,
          billingRate: "daily",
          address: "1 Test Street",
          city: "Manila",
          country: "Philippines",
          status: "available",
          cancellationPolicyId: policy,
        },
      });
      const from = (slot += 10);
      const booking = await Bookings.createBooking({
        venueId: venue.id,
        userId: guest,
        guestCount: 100,
        startDate: at(from),
        endDate: at(from + 2),
      } as never);
      const intent = await pay("booking", booking!.id);
      return { venue, id: booking!.id, from, intent };
    };
    const state = async (id: string) => {
      const b = await prisma.booking.findUniqueOrThrow({
        where: { id },
        include: { event: true, venueTransactions: true },
      });
      return {
        total: b.totalAmount.toNumber(),
        eventTotal: b.event.totalAmount.toNumber(),
        fee: b.event.platformFeeAmount.toNumber(),
        agreed: b.venueTransactions[0].agreedPrice.toNumber(),
        guests: b.guestCount,
        lineId: b.venueTransactions[0].id,
      };
    };

    it("charges added extra guests and pays the venue from the fee that was charged", async () => {
      // 12% for the original, 8% by the time guests are added.
      const rule = await prisma.platformFeeConfig.create({
        data: {
          name: `Venue fee ${run}`,
          transactionType: "venue",
          percentage: 12,
          fixedAmount: 100,
          priority: 5000,
          active: true,
        },
      });
      try {
        const { venue, id } = await bookedHall();
        expect(await state(id)).toMatchObject({ total: 22500, agreed: 20000 });
        await prisma.venue.update({
          where: { id: venue.id },
          data: { price: 99999 },
        });
        await prisma.platformFeeConfig.update({
          where: { id: rule.id },
          data: { percentage: 8 },
        });

        const req = await ask("booking", id, { proposedGuestCount: 120 });
        // 20 guests × 50 × 2 days + 8%, no second 100.
        expect(req.priceDelta.toNumber()).toBe(2160);
        const { deltaPaymentIntentId } = await Edits.approve(req.id, foxer);
        payChange(deltaPaymentIntentId!);

        // Stripe's webhook alone is enough.
        await (
          Payments as unknown as {
            settleSucceededIntent(pi: unknown): Promise<void>;
          }
        ).settleSucceededIntent(stripeState.intents.get(deltaPaymentIntentId!));
        const after = await state(id);
        expect(after).toMatchObject({
          total: 24660,
          eventTotal: 24660,
          fee: 2660,
          agreed: 22000,
          guests: 120,
        });
        await Payouts.createPayoutsForEventBooking(id);
        const payout = await prisma.payout.findFirstOrThrow({
          where: { sourceId: after.lineId },
        });
        expect(payout.payoutAmount.toNumber()).toBe(22000);
      } finally {
        await prisma.platformFeeConfig.delete({ where: { id: rule.id } });
      }
    });

    it("refunds a removed day by the policy, then a cancellation of what is left", async () => {
      const { id, from, intent } = await bookedHall();
      const req = await ask("booking", id, { proposedEndDate: at(from + 1) });
      expect(req.priceDelta.toNumber()).toBe(-5250);
      await Edits.approve(req.id, foxer);
      expect(await state(id)).toMatchObject({ total: 15750, agreed: 15000 });
      // Stripe's refund webhook marks the payment partly refunded.
      const [payment] = await PaymentRepo.getBookingPayments(id);
      await PaymentRepo.markRefundStatusFromRefunds(payment.id);

      await Bookings.cancelWithRefunds(id, guest);
      expect(stripeState.refunds).toMatchObject([
        { payment_intent: intent, amount: 525000 },
        // In all 10,500: the same as cancelling the whole 21,000 at 50%.
        { payment_intent: intent, amount: 525000 },
      ]);
    });

    it("refuses added days when the venue is taken", async () => {
      const { venue, id, from } = await bookedHall();
      await prisma.venue.update({
        where: { id: venue.id },
        data: { blockedDates: [new Date(at(from + 2))] as never },
      });
      await expect(
        ask("booking", id, { proposedEndDate: at(from + 3) }),
      ).rejects.toMatchObject({ code: "AVAILABILITY_CONFLICT" });
    });

    it("leaves a package's agreed lines to the package's own changes", async () => {
      const { id } = await bookedHall();
      await prisma.eventVenueTransaction.updateMany({
        where: { bookingId: id },
        data: { commissionPct: 10 },
      });
      await expect(
        ask("booking", id, { proposedGuestCount: 101 }),
      ).rejects.toThrow(/single-provider venue/);
    });
  });

  it("shows the whole history to both sides, the payout to the provider, and nothing to others", async () => {
    const { booking, from } = await bookedGear();
    const req = await ask("asset", booking.id, {
      proposedEndDate: at(from + 3),
    });
    const { deltaPaymentIntentId } = await Edits.approve(req.id, foxer);
    payChange(deltaPaymentIntentId!);
    await Edits.settlePayment(req.id);
    const see = (userId: string) =>
      request(app)
        .get("/api/v1/booking-edit-requests/breakdown")
        .query({ bookingKind: "asset", bookingId: booking.id })
        .set("Authorization", `Bearer ${createTestToken(userId)}`);

    const mine = await see(guest);
    expect(mine.status).toBe(200);
    expect(mine.body.data.lines).toHaveLength(2);
    expect(
      mine.body.data.payments.map(
        (p: { editRequestId: string | null }) => p.editRequestId,
      ),
    ).toEqual([null, req.id]);
    expect(mine.body.data.payout).toBeUndefined();
    const theirs = await see(foxer);
    expect(Number(theirs.body.data.payout.providerAmount)).toBe(6000);
    expect((await see(other)).status).toBe(400);
    const preview = await request(app)
      .post("/api/v1/booking-edit-requests/preview")
      .set("Authorization", `Bearer ${createTestToken(other)}`)
      .send({ bookingKind: "asset", bookingId: booking.id });
    expect(preview.status).toBe(400);
  });
});
