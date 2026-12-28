import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import { prisma } from "../src/utils/prisma";
import { only } from "./helpers/cleanup";

/**
 * api#786, #787 and #788 against a real database, with Stripe mocked: two
 * requests at the same moment refund once. Cancelling an Event, approving a
 * price-lowering booking change and retrying a failed refund each claim their
 * row before Stripe is called, and send the refund with an idempotency key.
 *
 * Deletes only what it creates.
 */

const stripeMock = vi.hoisted(() => ({
  refundsCreate: vi.fn(),
  refundsList: vi.fn(async () => ({ data: [] as unknown[] })),
  sessionsCreate: vi.fn(async () => ({
    id: `cs_test_${Math.random().toString(36).slice(2)}`,
    url: "http://checkout.url",
  })),
}));
vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create: stripeMock.sessionsCreate } };
    paymentIntents = {
      retrieve: vi.fn(),
      cancel: vi.fn(),
      create: vi.fn(),
    };
    refunds = {
      create: stripeMock.refundsCreate,
      list: stripeMock.refundsList,
      retrieve: async (id: string) => ({ id, status: "succeeded" }),
    };
    transfers = { createReversal: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const EventRequestSvc = (
  await import("../src/modules/event-request/event-request.service")
).default;
const EventTransactionSvc = (
  await import("../src/modules/event-transaction/event-transaction.service")
).default;
const EventCheckoutSvc = (
  await import("../src/modules/payment/event-checkout.service")
).default;
const BookingEditRequestSvc = (
  await import("../src/modules/booking-edit-request/booking-edit-request.service")
).default;
const RefundSvc = (await import("../src/modules/refund/refund.service"))
  .default;
const { sendRefund } = await import("../src/modules/refund/refund-outbox");

/** A Stripe refund that takes a moment, so two requests really overlap. */
const slowRefund = async (args: { amount: number }) => {
  await new Promise((r) => setTimeout(r, 60));
  return {
    id: `re_test_${Math.random().toString(36).slice(2)}`,
    status: "succeeded",
    amount: args.amount,
  };
};

describe("refund claims (api#786, #787, #788)", () => {
  const runId = Math.random().toString(36).substring(7);
  const ids: Record<string, string> = {};
  const userIds: string[] = [];
  const assetIds: string[] = [];
  const assetBookingIds: string[] = [];

  const user = async (key: string, extra: Record<string, unknown> = {}) => {
    const u = await prisma.user.create({
      data: {
        email: `claims-${key}-${runId}@example.com`,
        name: `Claims ${key}`,
        password: "pw",
        isEmailVerified: true,
        ...extra,
      },
    });
    userIds.push(u.id);
    return u.id;
  };

  /** A paid gear booking whose Stripe payment is `pi_…`. */
  const paidGearBooking = async (key: string, totalAmount: number) => {
    const asset = await prisma.asset.create({
      data: {
        ownerId: ids.owner,
        category: "lighting",
        name: `Claims lights ${key}`,
        description: "Lights for a stage",
        price: 1000,
        billingRate: "daily",
        quantity: 5,
      },
    });
    assetIds.push(asset.id);
    const booking = await prisma.assetBooking.create({
      data: {
        assetId: asset.id,
        userId: ids.client,
        startDate: new Date(Date.now() + 10 * 86_400_000),
        endDate: new Date(Date.now() + 11 * 86_400_000),
        quantity: 2,
        totalAmount,
        status: "confirmed",
        paymentStatus: "paid",
        paymentTransactionId: `pi_claims_${key}_${runId}`,
      },
    });
    assetBookingIds.push(booking.id);
    return booking;
  };

  beforeAll(async () => {
    ids.foxer = await user("foxer", {
      roleType: ["eventFoxer"],
      commissionPct: 10,
    });
    ids.client = await user("client");
    ids.caterer = await user("caterer");
    ids.owner = await user("owner");

    const policy = await prisma.cancellationPolicy.create({
      data: {
        name: `Claims 100% ${runId}`,
        rules: { create: [{ hoursBeforeEvent: 0, refundPercent: 100 }] },
      },
    });
    ids.policy = policy.id;
    ids.catering = (
      await prisma.service.create({
        data: {
          ownerId: ids.caterer,
          category: "catering",
          name: `Claims catering ${runId}`,
          description: "desc",
          price: 5000,
          billingRate: "daily",
          status: "available",
          cancellationPolicyId: ids.policy,
        },
      })
    ).id;
    ids.template = (
      await prisma.eventTemplate.create({
        data: {
          ownerId: ids.foxer,
          name: `Claims template ${runId}`,
          description: "desc",
          category: "corporate",
          templateServices: { create: [{ serviceId: ids.catering }] },
        },
      })
    ).id;
    const start = new Date(Date.now() + 30 * 86_400_000);
    const end = new Date(start.getTime() + 12 * 3_600_000);
    ids.event = (
      await EventRequestSvc.spawnRequestFromTemplate({
        clientId: ids.client,
        templateId: ids.template,
        name: "Claims event",
        description: "desc",
        startAt: start,
        endAt: end,
        guestCount: 50,
      })
    ).id;
    ids.booking = (
      await prisma.booking.create({
        data: {
          eventId: ids.event,
          userId: ids.client,
          guestCount: 50,
          totalAmount: 5900,
          status: "pending",
          startAt: start,
          endAt: end,
        },
      })
    ).id;
    await EventTransactionSvc.createTransactionsFromTemplate(
      ids.event,
      ids.booking,
    );
    const { invoice } = await EventCheckoutSvc.createEventCheckout(
      ids.event,
      ids.client,
    );
    ids.invoice = invoice.id;
    await prisma.invoice.update({
      where: { id: invoice.id },
      data: { status: "paid" },
    });
    await prisma.payment.create({
      data: {
        invoiceId: invoice.id,
        amount: invoice.grossAmount,
        method: "card",
        providerReference: `pi_claims_event_${runId}`,
        status: "paid",
        paidAt: new Date(),
      },
    });
  });

  afterAll(async () => {
    const payerId = only(ids.client);
    await prisma.refund.deleteMany({
      where: {
        OR: [
          { payment: { invoice: { payerId } } },
          { assetBookingId: { in: assetBookingIds } },
        ],
      },
    });
    await prisma.bookingEditRequest.deleteMany({
      where: { assetBookingId: { in: assetBookingIds } },
    });
    await prisma.assetBooking.deleteMany({
      where: { id: { in: assetBookingIds } },
    });
    await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
    await prisma.payment.deleteMany({ where: { invoice: { payerId } } });
    await prisma.checkout.deleteMany({ where: { invoice: { payerId } } });
    await prisma.invoice.deleteMany({ where: { payerId } });
    if (ids.event) {
      await prisma.eventServiceTransaction.deleteMany({
        where: { eventId: ids.event },
      });
      await prisma.booking.deleteMany({ where: { eventId: ids.event } });
      await prisma.event.deleteMany({ where: { id: ids.event } });
    }
    await prisma.eventTemplate.deleteMany({
      where: { id: only(ids.template) },
    });
    await prisma.service.deleteMany({ where: { id: only(ids.catering) } });
    await prisma.cancellationPolicy.deleteMany({
      where: { id: only(ids.policy) },
    });
    await prisma.auditLog.deleteMany({ where: { actorId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  beforeEach(() => {
    stripeMock.refundsList.mockReset();
    stripeMock.refundsList.mockImplementation(async () => ({ data: [] }));
    stripeMock.refundsCreate.mockReset();
    stripeMock.refundsCreate.mockImplementation(slowRefund);
  });

  it("refunds an Event's lines once when it is cancelled twice at the same moment (api#786)", async () => {
    const [a, b] = await Promise.allSettled([
      EventCheckoutSvc.cancelEvent(ids.event, ids.client),
      EventCheckoutSvc.cancelEvent(ids.event, ids.client),
    ]);

    const results = [a, b];
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as
      PromiseRejectedResult | undefined;
    expect(lost?.reason).toMatchObject({ status: 409 });

    expect(stripeMock.refundsCreate).toHaveBeenCalledTimes(1);
    const [, options] = stripeMock.refundsCreate.mock.calls[0];
    expect(options.idempotencyKey).toMatch(/^event-cancel-/);
    const rows = await prisma.refund.count({
      where: { payment: { invoice: { payerId: ids.client } } },
    });
    expect(rows).toBe(1);
  });

  it("refunds the price drop once when a booking change is approved twice at the same moment (api#787)", async () => {
    const booking = await paidGearBooking("edit", 2100);
    const request = await prisma.bookingEditRequest.create({
      data: {
        assetBookingId: booking.id,
        requestedById: ids.client,
        proposedQuantity: 1,
        currentTotalAmount: 2100,
        proposedTotalAmount: 1050,
        priceDelta: -1050,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });

    const results = await Promise.allSettled([
      BookingEditRequestSvc.approve(request.id, ids.owner),
      BookingEditRequestSvc.approve(request.id, ids.owner),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(stripeMock.refundsCreate).toHaveBeenCalledTimes(1);
    const [args, options] = stripeMock.refundsCreate.mock.calls[0];
    expect(args.amount).toBe(105000);
    expect(options.idempotencyKey).toBe(`booking-edit-refund-${request.id}`);
    expect(
      await prisma.refund.count({ where: { assetBookingId: booking.id } }),
    ).toBe(1);
    const after = await prisma.assetBooking.findUniqueOrThrow({
      where: { id: booking.id },
    });
    expect(after.quantity).toBe(1);
  });

  it("makes the change and keeps the refund to send when Stripe doesn't answer (api#851)", async () => {
    const booking = await paidGearBooking("edit-retry", 2100);
    const request = await prisma.bookingEditRequest.create({
      data: {
        assetBookingId: booking.id,
        requestedById: ids.client,
        proposedQuantity: 1,
        currentTotalAmount: 2100,
        proposedTotalAmount: 1050,
        priceDelta: -1050,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    stripeMock.refundsCreate.mockRejectedValueOnce(new Error("timed out"));

    const approved = await BookingEditRequestSvc.approve(request.id, ids.owner);
    expect(approved.appliedAt).not.toBeNull();
    const owed = await prisma.refund.findMany({
      where: { assetBookingId: booking.id },
    });
    expect(owed).toMatchObject([
      { status: "pending", providerReference: null, lastError: "timed out" },
    ]);

    await prisma.refund.update({
      where: { id: owed[0].id },
      data: { nextAttemptAt: new Date() },
    });
    expect((await sendRefund(owed[0].id)).status).toBe("succeeded");
    const keys = stripeMock.refundsCreate.mock.calls.map(
      ([, o]) => o.idempotencyKey,
    );
    expect(new Set(keys)).toEqual(
      new Set([`booking-edit-refund-${request.id}`]),
    );
  });

  it("retries a failed refund once when it is retried twice at the same moment (api#788)", async () => {
    const booking = await paidGearBooking("retry", 1000);
    const refund = await prisma.refund.create({
      data: {
        assetBookingId: booking.id,
        amount: 1000,
        status: "failed",
        reason: "Refund attempt failed: network",
      },
    });

    const results = await Promise.allSettled([
      RefundSvc.retryRefund(refund.id, ids.owner),
      RefundSvc.retryRefund(refund.id, ids.owner),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(stripeMock.refundsCreate).toHaveBeenCalledTimes(1);
    const [args, options] = stripeMock.refundsCreate.mock.calls[0];
    // A gear refund has no Payment row: it goes to the booking's own payment.
    expect(args.payment_intent).toBe(booking.paymentTransactionId);
    expect(options.idempotencyKey).toMatch(/^refund-.+-r\d+$/);
    const after = await prisma.refund.findUniqueOrThrow({
      where: { id: refund.id },
    });
    expect(after.status).toBe("succeeded");
    expect(after.providerReference).toMatch(/^re_test_/);
  });

  it("keeps an ambiguous Stripe timeout pending instead of risking a second refund", async () => {
    const booking = await paidGearBooking("retry-ambiguous", 800);
    const refund = await prisma.refund.create({
      data: {
        assetBookingId: booking.id,
        amount: 800,
        status: "failed",
        reason: "Refund attempt failed: network",
      },
    });
    const acceptedByStripe = new Set<string>();
    stripeMock.refundsCreate.mockImplementationOnce(
      async (
        _args: { payment_intent: string; amount: number },
        options: { idempotencyKey: string },
      ) => {
        // Stripe accepted the refund, but the response was lost in transit.
        acceptedByStripe.add(options.idempotencyKey);
        throw new Error("socket hang up");
      },
    );

    await expect(RefundSvc.retryRefund(refund.id, ids.owner)).rejects.toThrow(
      /outcome is unknown/,
    );
    expect(
      (await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } }))
        .status,
    ).toBe("pending");

    await expect(RefundSvc.retryRefund(refund.id, ids.owner)).rejects.toThrow(
      /Only failed refunds can be retried/,
    );
    expect(acceptedByStripe.size).toBe(1);
    expect(stripeMock.refundsCreate).toHaveBeenCalledTimes(1);
  });

  it("sends an ambiguous refund later without creating a second one when Stripe already has it (api#791)", async () => {
    const booking = await paidGearBooking("retry-found", 700);
    const refund = await prisma.refund.create({
      data: {
        assetBookingId: booking.id,
        amount: 700,
        status: "failed",
        reason: "Refund attempt failed: network",
      },
    });
    // What Stripe recorded, though the client never heard back.
    const atStripe: Array<{
      id: string;
      status: string;
      amount: number;
      payment_intent: string;
      metadata: Record<string, string>;
    }> = [];
    stripeMock.refundsCreate.mockImplementationOnce(
      async (
        args: {
          payment_intent: string;
          amount: number;
          metadata: Record<string, string>;
        },
        _options: { idempotencyKey: string },
      ) => {
        atStripe.push({
          id: "re_test_lost_response",
          status: "succeeded",
          amount: args.amount,
          payment_intent: args.payment_intent,
          metadata: args.metadata,
        });
        throw new Error("socket hang up");
      },
    );
    stripeMock.refundsList.mockImplementation(async () => ({
      data: atStripe,
    }));

    await expect(RefundSvc.retryRefund(refund.id, ids.owner)).rejects.toThrow(
      /outcome is unknown/,
    );
    const pending = await prisma.refund.findUniqueOrThrow({
      where: { id: refund.id },
    });
    expect(pending.status).toBe("pending");

    // The worker picks it up when it is due.
    await prisma.refund.update({
      where: { id: refund.id },
      data: { nextAttemptAt: new Date() },
    });
    const sent = await sendRefund(refund.id);

    expect(sent.status).toBe("succeeded");
    expect(sent.providerReference).toBe("re_test_lost_response");
    expect(stripeMock.refundsList).toHaveBeenCalled();
    expect(stripeMock.refundsCreate).toHaveBeenCalledTimes(1);
    expect(atStripe).toHaveLength(1);
  });

  it("puts a refund back to failed when Stripe refuses the retry, so it can be tried again (api#788)", async () => {
    const booking = await paidGearBooking("retry-refused", 500);
    const refund = await prisma.refund.create({
      data: {
        assetBookingId: booking.id,
        amount: 500,
        status: "failed",
        reason: "Refund attempt failed: network",
      },
    });
    stripeMock.refundsCreate.mockRejectedValueOnce(
      Object.assign(new Error("card_declined"), {
        statusCode: 400,
        code: "card_declined",
      }),
    );

    await expect(RefundSvc.retryRefund(refund.id, ids.owner)).rejects.toThrow(
      /Retry failed: card_declined/,
    );
    expect(
      (await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } }))
        .status,
    ).toBe("failed");

    await RefundSvc.retryRefund(refund.id, ids.owner);
    expect(
      (await prisma.refund.findUniqueOrThrow({ where: { id: refund.id } }))
        .status,
    ).toBe("succeeded");
  });
});
