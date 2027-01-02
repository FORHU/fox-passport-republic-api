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
import PaymentRepo from "../src/modules/payment/payment.repository";

/**
 * One outstanding balance per booking, whichever way it is paid (api#562,
 * api#563; requirements/one-outstanding-balance.md), against a real database
 * with Stripe faked in memory:
 *
 * - both ways of paying (the booking's PaymentIntent and the event's Pay Now
 *   checkout) read one ledger and refuse once nothing is owed;
 * - partly paid → only the rest, and only the normal way;
 * - an unfinished attempt is checked at Stripe before another starts, and
 *   its reference is cleared only when Stripe says it is finished;
 * - a successful payment settles once: booking confirmed, lines approved,
 *   check-in, stamp; a redelivered webhook changes nothing.
 *
 * Deletes only what it creates.
 */

type FakeIntent = {
  id: string;
  amount: number;
  currency: string;
  status: string;
  client_secret: string;
  metadata: Record<string, string>;
  customer?: string;
  setup_future_usage?: string;
};
type FakeSession = {
  id: string;
  status: string;
  payment_status: string;
  url: string;
};

const fake = vi.hoisted(() => ({
  /** Unique per run: providerReference and providerSessionId are unique. */
  run: Math.random().toString(36).slice(2, 8),
  intents: new Map<string, FakeIntent>(),
  sessions: new Map<string, FakeSession>(),
  /** The first response per idempotency key, replayed as Stripe does. */
  replays: new Map<string, FakeIntent>(),
  n: 0,
  /** Every cancel request fails, as a timeout would. */
  cancelFails: false,
  /** Stripe can't be reached at all. */
  unreachable: false,
  /** Updating a card-saving preference fails. */
  setupUpdateFails: false,
}));

vi.mock("stripe", () => ({
  default: class {
    paymentIntents = {
      create: vi.fn(
        async (
          params: {
            amount: number;
            currency: string;
            metadata: Record<string, string>;
            customer?: string;
            setup_future_usage?: string;
          },
          opts?: { idempotencyKey?: string },
        ) => {
          // Like Stripe, a repeated key replays the FIRST response: the
          // status the intent had when it was made, not its status now.
          const replay =
            opts?.idempotencyKey && fake.replays.get(opts.idempotencyKey);
          if (replay) {
            return {
              ...replay,
              lastResponse: { headers: { "idempotent-replayed": "true" } },
            };
          }
          const intent: FakeIntent = {
            id: `pi_fake_${fake.run}_${++fake.n}`,
            amount: params.amount,
            currency: params.currency,
            status: "requires_payment_method",
            client_secret: `secret_${fake.n}`,
            metadata: params.metadata,
            customer: params.customer,
            setup_future_usage: params.setup_future_usage,
          };
          fake.intents.set(intent.id, intent);
          if (opts?.idempotencyKey)
            fake.replays.set(opts.idempotencyKey, { ...intent });
          return { ...intent };
        },
      ),
      retrieve: vi.fn(async (id: string) => {
        if (fake.unreachable) throw new Error("ECONNRESET");
        return { ...fake.intents.get(id)! };
      }),
      update: vi.fn(async (id: string, params: Partial<FakeIntent>) => {
        if (
          fake.setupUpdateFails &&
          Object.prototype.hasOwnProperty.call(params, "setup_future_usage")
        ) {
          throw new Error("Stripe update failed");
        }
        const intent = fake.intents.get(id)!;
        Object.assign(intent, params);
        return { ...intent };
      }),
      cancel: vi.fn(async (id: string) => {
        if (fake.unreachable || fake.cancelFails) throw new Error("ETIMEDOUT");
        const intent = fake.intents.get(id)!;
        if (!intent.status.startsWith("requires_")) {
          throw new Error(`can't cancel a ${intent.status} PaymentIntent`);
        }
        intent.status = "canceled";
        return { ...intent };
      }),
    };
    checkout = {
      sessions: {
        create: vi.fn(async () => {
          const session: FakeSession = {
            id: `cs_fake_${fake.run}_${++fake.n}`,
            status: "open",
            payment_status: "unpaid",
            url: "http://checkout.url",
          };
          fake.sessions.set(session.id, session);
          return { ...session };
        }),
        retrieve: vi.fn(async (id: string) => {
          if (fake.unreachable) throw new Error("ECONNRESET");
          return { ...fake.sessions.get(id)! };
        }),
        expire: vi.fn(async (id: string) => {
          if (fake.unreachable) throw new Error("ETIMEDOUT");
          const session = fake.sessions.get(id)!;
          if (session.status !== "open") throw new Error("not open");
          session.status = "expired";
          return { ...session };
        }),
      },
    };
    transfers = {
      create: vi.fn(async () => ({ id: "tr_fake" })),
      createReversal: vi.fn(),
    };
    refunds = { create: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));
// Notifications are sent without waiting; stub them so none writes after
// cleanup has deleted its user.
const notices = vi.hoisted(() => ({
  create: vi.fn().mockResolvedValue({}),
  email: vi.fn().mockResolvedValue(true),
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: notices.create },
}));
vi.mock("../src/utils/emails/confirmation", () => ({
  sendBookingConfirmationEmail: notices.email,
}));

const PaymentSvc = (await import("../src/modules/payment/payment.service"))
  .default;
const EventCheckoutSvc = (
  await import("../src/modules/payment/event-checkout.service")
).default;
const WebhookSvc = (await import("../src/modules/payment/webhook.service"))
  .default;
const BookingSvc = (await import("../src/modules/booking/booking.service"))
  .default;

const run = fake.run;
const DAY = 86_400_000;
let client = "";
let host = "";
let stranger = "";
let venue = "";

/** The booking's own total: the 1,000 venue line plus the 5% platform fee. */
const TOTAL = 1050;

const makeUser = async (name: string) =>
  (
    await prisma.user.create({
      data: {
        email: `settle-${name}-${run}@test.com`,
        username: `settle_${name}_${run}`,
        password: "pw",
        name,
        isEmailVerified: true,
      },
    })
  ).id;

/**
 * An event with one 1,000 venue line and its booking, as booking creates
 * them. `pendingPayment`: the payment `POST /bookings` makes; the legacy
 * match flow makes none.
 */
async function book(
  opts: { pendingPayment?: boolean; total?: number } = {},
): Promise<{ eventId: string; bookingId: string; lineId: string }> {
  const startAt = new Date(Date.now() - DAY);
  const endAt = new Date(startAt.getTime() + DAY / 4);
  const total = opts.total ?? TOTAL;
  const event = await prisma.event.create({
    data: {
      clientId: client,
      organizerId: host,
      name: "Settlement night",
      description: "desc",
      eventCategory: "social",
      startAt,
      endAt,
      guestCount: 2,
      totalAmount: total,
    },
  });
  const booking = await prisma.booking.create({
    data: {
      eventId: event.id,
      userId: client,
      guestCount: 2,
      totalAmount: total,
      status: "pending",
      startAt,
      endAt,
      ticketCode: `SETL-${Math.random().toString(36).slice(2, 10)}`,
    },
  });
  const line = await prisma.eventVenueTransaction.create({
    data: {
      eventId: event.id,
      bookingId: booking.id,
      venueId: venue,
      providerId: host,
      agreedPrice: 1000,
      status: "pending",
    },
  });
  if (opts.pendingPayment ?? true) {
    await PaymentSvc.createPayment({
      bookingId: booking.id,
      amount: total,
      currency: "PHP",
      method: "pending",
      paymentType: "full",
    });
  }
  return { eventId: event.id, bookingId: booking.id, lineId: line.id };
}

const startIntent = (bookingId: string, userId = client) =>
  PaymentSvc.createPaymentIntent({ bookingId }, { userId });

const startPayNow = (eventId: string, userId = client) =>
  EventCheckoutSvc.createEventCheckout(eventId, userId);

/** Stripe reports the intent paid: `payment_intent.succeeded`. */
async function intentSucceeds(intentId: string) {
  const intent = fake.intents.get(intentId)!;
  intent.status = "succeeded";
  await PaymentSvc.handleStripeEvent({
    type: "payment_intent.succeeded",
    data: { object: { ...intent } },
  } as never);
}

/** The booking's active Pay Now checkout: its invoice bills the line. */
const activeCheckout = (lineId: string) =>
  prisma.checkout.findFirstOrThrow({
    where: {
      status: "active",
      invoice: { items: { some: { sourceId: lineId } } },
    },
    include: { invoice: true },
  });

/** Stripe reports the Pay Now session paid: `checkout.session.completed`. */
async function sessionPaid(lineId: string) {
  const checkout = await activeCheckout(lineId);
  const session = fake.sessions.get(checkout.providerSessionId!)!;
  session.status = "complete";
  session.payment_status = "paid";
  const reference = `pi_session_${lineId}`;
  await WebhookSvc.handlePaymentSuccess(
    checkout.providerSessionId!,
    reference,
    checkout.invoice.grossAmount.toNumber(),
    "php",
  );
  return { sessionId: checkout.providerSessionId!, reference };
}

const bookingOf = (id: string) =>
  prisma.booking.findUniqueOrThrow({ where: { id } });
const lineOf = (id: string) =>
  prisma.eventVenueTransaction.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  // Whatever a crashed run of this file left behind.
  await cleanUp(
    (
      await prisma.user.findMany({
        where: { email: { startsWith: "settle-", endsWith: "@test.com" } },
        select: { id: true },
      })
    ).map((u) => u.id),
  );
  client = await makeUser("client");
  host = await makeUser("host");
  stranger = await makeUser("stranger");
  venue = (
    await prisma.venue.create({
      data: {
        mayorId: host,
        category: "indoor",
        name: `Settlement Hall ${run}`,
        description: "A hall",
        capacity: 100,
        price: 1000,
        billingRate: "daily",
        address: "1 Test Street",
        city: "Manila",
        country: "Philippines",
        status: "available",
      },
    })
  ).id;
});

beforeEach(() => {
  notices.create.mockClear();
  notices.email.mockClear();
  fake.cancelFails = false;
  fake.unreachable = false;
  fake.setupUpdateFails = false;
});

function expectOneConfirmation(bookingId: string) {
  expect(notices.email).toHaveBeenCalledTimes(1);
  expect(notices.email).toHaveBeenCalledWith(
    expect.objectContaining({
      bookingId,
      to: `settle-client-${run}@test.com`,
      eventName: "Settlement night",
    }),
  );
  const recipients = notices.create.mock.calls
    .filter(([notice]) => notice.type === "BOOKING_CONFIRMED")
    .map(([notice]) => notice.userId);
  expect(recipients.sort()).toEqual([client, host].sort());
}

/** Deletes everything these users made. */
async function cleanUp(users: string[]) {
  if (users.length === 0) return;
  const invoices = (
    await prisma.invoice.findMany({
      where: { payerId: { in: users } },
      select: { id: true },
    })
  ).map((i) => i.id);
  const lines = (
    await prisma.eventVenueTransaction.findMany({
      where: { providerId: { in: users } },
      select: { id: true },
    })
  ).map((l) => l.id);
  await prisma.passportStamp.deleteMany({
    where: { booking: { userId: { in: users } } },
  });
  await prisma.payout.deleteMany({ where: { sourceId: { in: lines } } });
  await prisma.payout.deleteMany({ where: { providerId: { in: users } } });
  await prisma.voucherRedemption.deleteMany({
    where: { invoiceId: { in: invoices } },
  });
  await prisma.payment.deleteMany({ where: { invoiceId: { in: invoices } } });
  await prisma.checkout.deleteMany({ where: { invoiceId: { in: invoices } } });
  await prisma.invoice.deleteMany({ where: { id: { in: invoices } } });
  await prisma.eventVenueTransaction.deleteMany({
    where: { providerId: { in: users } },
  });
  await prisma.booking.deleteMany({ where: { userId: { in: users } } });
  await prisma.event.deleteMany({ where: { organizerId: { in: users } } });
  await prisma.venue.deleteMany({ where: { mayorId: { in: users } } });
  await prisma.passport.deleteMany({ where: { userId: { in: users } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: users } } });
  await prisma.user.deleteMany({ where: { id: { in: users } } });
}

afterAll(() => cleanUp([client, host, stranger]));

describe("settled once, by every way of paying", () => {
  it("Pay Now paid → booking confirmed, line approved → check-in → stamp (api#562)", async () => {
    const { eventId, bookingId, lineId } = await book();
    await startPayNow(eventId);
    await sessionPaid(lineId);

    expect((await bookingOf(bookingId)).status).toBe("confirmed");
    expect((await lineOf(lineId)).status).toBe("approved");
    await BookingSvc.checkInAndSettle(bookingId, host);
    expect(
      await prisma.passportStamp.findFirst({
        where: { bookingId, forGuest: false },
      }),
    ).not.toBeNull();
  });

  it("a redelivered Pay Now webhook changes nothing", async () => {
    const { eventId, bookingId, lineId } = await book();
    await startPayNow(eventId);
    const { sessionId, reference } = await sessionPaid(lineId);
    const payments = await prisma.payment.count({
      where: { providerReference: reference },
    });
    const confirmedAt = (await bookingOf(bookingId)).updatedAt;

    await WebhookSvc.handlePaymentSuccess(sessionId, reference, TOTAL, "php");

    expect(
      await prisma.payment.count({ where: { providerReference: reference } }),
    ).toBe(payments);
    expect((await bookingOf(bookingId)).updatedAt).toEqual(confirmedAt);
    expect(await PaymentSvc.settleBooking(bookingId)).toBe(false);
    expectOneConfirmation(bookingId);
  });

  it("legacy match payment (no pending payment) approves the line → check-in → stamp (api#563)", async () => {
    const { bookingId, lineId } = await book({ pendingPayment: false });
    const { paymentIntentId } = await startIntent(bookingId);
    expect((await bookingOf(bookingId)).openPaymentIntentId).toBe(
      paymentIntentId,
    );

    await intentSucceeds(paymentIntentId);

    const booking = await bookingOf(bookingId);
    expect(booking.status).toBe("confirmed");
    expect(booking.openPaymentIntentId).toBeNull();
    expect((await lineOf(lineId)).status).toBe("approved");
    await BookingSvc.checkInAndSettle(bookingId, host);
    expect(
      await prisma.passportStamp.findFirst({
        where: { bookingId, forGuest: false },
      }),
    ).not.toBeNull();
  });

  it("a redelivered PaymentIntent webhook confirms nothing twice", async () => {
    const { bookingId } = await book();
    const { paymentIntentId } = await startIntent(bookingId);
    await intentSucceeds(paymentIntentId);
    const paid = await prisma.payment.count({
      where: { providerReference: paymentIntentId, status: "paid" },
    });

    await intentSucceeds(paymentIntentId);

    expect(
      await prisma.payment.count({
        where: { providerReference: paymentIntentId, status: "paid" },
      }),
    ).toBe(paid);
    expect(await PaymentSvc.settleBooking(bookingId)).toBe(false);
    expectOneConfirmation(bookingId);
  });

  it("sends no booking confirmations when Stripe declines the payment", async () => {
    const { bookingId, lineId } = await book();
    const { paymentIntentId } = await startIntent(bookingId);
    await PaymentSvc.handleStripeEvent({
      type: "payment_intent.payment_failed",
      data: { object: fake.intents.get(paymentIntentId)! },
    } as never);

    expect(await PaymentRepo.getBookingPayments(bookingId)).toMatchObject([
      { status: "failed", providerReference: paymentIntentId },
    ]);
    expect((await bookingOf(bookingId)).status).toBe("pending");
    expect((await lineOf(lineId)).status).toBe("pending");
    expect(notices.email).not.toHaveBeenCalled();
    expect(notices.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "BOOKING_CONFIRMED" }),
    );
  });

  it("keeps one settled payment and the host's notice after guest delivery fails and Stripe replays", async () => {
    const { bookingId, lineId } = await book();
    const { paymentIntentId } = await startIntent(bookingId);
    const delivered: string[] = [];
    notices.email.mockResolvedValueOnce(false);
    await notices.create.withImplementation(
      async (notice) => {
        if (notice.type !== "BOOKING_CONFIRMED") return {};
        if (notice.userId === client)
          throw new Error("Guest notice unavailable");
        delivered.push(notice.userId);
        return {};
      },
      async () => {
        await intentSucceeds(paymentIntentId);
        const booking = await bookingOf(bookingId);
        expect(booking.status).toBe("confirmed");
        expect((await lineOf(lineId)).status).toBe("approved");
        const payments = await PaymentRepo.getBookingPayments(bookingId);
        expect(payments).toMatchObject([
          { status: "paid", providerReference: paymentIntentId },
        ]);
        expect(payments[0].amount.toNumber()).toBe(TOTAL);
        expect(delivered).toEqual([host]);

        await intentSucceeds(paymentIntentId);
        expect(await PaymentRepo.getBookingPayments(bookingId)).toEqual(
          payments,
        );
        expect(await bookingOf(bookingId)).toEqual(booking);
        expect((await lineOf(lineId)).status).toBe("approved");
        expect(
          [...fake.intents.values()].filter(
            (i) => i.metadata.bookingId === bookingId,
          ),
        ).toHaveLength(1);
        expect(delivered).toEqual([host]);
        expect(notices.create).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: client,
            type: "BOOKING_CONFIRMED",
          }),
        );
        expect(notices.email).toHaveBeenCalledWith(
          expect.objectContaining({ bookingId }),
        );
      },
    );
  });

  it("never changes a cancelled booking", async () => {
    const { bookingId, lineId } = await book();
    const { paymentIntentId } = await startIntent(bookingId);
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "cancelled" },
    });

    await intentSucceeds(paymentIntentId);

    expect((await bookingOf(bookingId)).status).toBe("cancelled");
    expect((await lineOf(lineId)).status).toBe("pending");
  });
});

describe("the page and Stripe's webhook at the same moment", () => {
  const confirm = (bookingId: string, transactionId: string) =>
    BookingSvc.confirmPayment(
      bookingId,
      { amount: TOTAL, method: "stripe", transactionId },
      { userId: client },
    );
  const paymentsOf = (bookingId: string) =>
    prisma.payment.findMany({
      where: { invoice: { items: { some: { sourceId: bookingId } } } },
      select: { status: true, providerReference: true, amount: true },
    });

  it.each([
    ["a payment is waiting", true, false],
    ["a card was declined first", true, true],
    ["no payment was made yet", false, false],
  ])(
    "records one payment for one charge when %s",
    async (_, waiting, declined) => {
      for (let i = 0; i < 8; i++) {
        notices.create.mockClear();
        notices.email.mockClear();
        const { bookingId } = await book({ pendingPayment: waiting });
        const { paymentIntentId } = await startIntent(bookingId);
        if (declined) {
          await PaymentSvc.handleStripeEvent({
            type: "payment_intent.payment_failed",
            data: { object: { ...fake.intents.get(paymentIntentId)! } },
          } as never);
        }
        fake.intents.get(paymentIntentId)!.status = "succeeded";

        const done = await Promise.allSettled([
          confirm(bookingId, paymentIntentId),
          intentSucceeds(paymentIntentId),
          intentSucceeds(paymentIntentId),
        ]);

        expect(done.filter((d) => d.status === "rejected")).toEqual([]);
        const paid = await paymentsOf(bookingId);
        expect(paid).toHaveLength(1);
        expect(paid[0]).toMatchObject({
          status: "paid",
          providerReference: paymentIntentId,
        });
        expect(paid[0].amount.toNumber()).toBe(TOTAL);
        expect((await bookingOf(bookingId)).status).toBe("confirmed");
        expectOneConfirmation(bookingId);
      }
    },
  );

  it("records one payment when the webhook lands while the page is recording", async () => {
    const { bookingId } = await book();
    const { paymentIntentId } = await startIntent(bookingId);
    fake.intents.get(paymentIntentId)!.status = "succeeded";
    const real = PaymentSvc.updatePayment.bind(PaymentSvc);
    const update = vi
      .spyOn(PaymentSvc, "updatePayment")
      .mockImplementationOnce(async (...args) => {
        const updated = await real(...args);
        await intentSucceeds(paymentIntentId);
        return updated;
      });
    try {
      await confirm(bookingId, paymentIntentId);
      expect(update).toHaveBeenCalled();
    } finally {
      update.mockRestore();
    }
    expect(await paymentsOf(bookingId)).toHaveLength(1);
  });

  it("settles the waiting payment, not an older declined one", async () => {
    const { bookingId } = await book();
    const declined = await PaymentSvc.createPayment({
      bookingId,
      amount: TOTAL,
      currency: "PHP",
      method: "stripe",
      paymentType: "full",
      paymentStatus: "failed",
      transactionId: `pi_old_${run}`,
    });
    const { paymentIntentId } = await startIntent(bookingId);
    await intentSucceeds(paymentIntentId);
    const rows = await paymentsOf(bookingId);
    expect(rows).toHaveLength(2);
    expect(
      rows.find((r) => r.providerReference === declined.providerReference)
        ?.status,
    ).toBe("failed");
    expect(
      rows.find((r) => r.providerReference === paymentIntentId)?.status,
    ).toBe("paid");
  });

  it("leaves a refunded payment refunded when the page is opened again", async () => {
    const { bookingId } = await book();
    const { paymentIntentId } = await startIntent(bookingId);
    await intentSucceeds(paymentIntentId);
    await prisma.payment.update({
      where: { providerReference: paymentIntentId },
      data: { status: "partially_refunded" },
    });
    await confirm(bookingId, paymentIntentId).catch(() => undefined);
    await intentSucceeds(paymentIntentId);
    expect((await paymentsOf(bookingId)).map((p) => p.status)).toEqual([
      "partially_refunded",
    ]);
  });

  it("counts a venue voucher once, also when only the webhook arrives", async () => {
    const promotion = await prisma.promotion.create({
      data: {
        name: `Settle ${run}`,
        discountType: "fixed",
        discountValue: 100,
        vouchers: { create: { code: `SETTLE-${run}` } },
      },
      include: { vouchers: true },
    });
    const voucherId = promotion.vouchers[0].id;
    try {
      for (const pageToo of [false, true]) {
        const { bookingId, eventId } = await book();
        await prisma.event.update({
          where: { id: eventId },
          data: { voucherId, discountAmount: 100 },
        });
        const { paymentIntentId } = await startIntent(bookingId);
        await intentSucceeds(paymentIntentId);
        if (pageToo) await confirm(bookingId, paymentIntentId);
        await intentSucceeds(paymentIntentId);
        expect(
          await prisma.voucherRedemption.count({ where: { eventId } }),
        ).toBe(1);
      }
    } finally {
      await prisma.voucherRedemption.deleteMany({ where: { voucherId } });
      await prisma.event.updateMany({
        where: { voucherId },
        data: { voucherId: null },
      });
      await prisma.voucher.deleteMany({ where: { id: voucherId } });
      await prisma.promotion.delete({ where: { id: promotion.id } });
    }
  });
});

describe("one balance: paid once, by either way", () => {
  it("paid by PaymentIntent → Pay Now refused", async () => {
    const { eventId, bookingId } = await book();
    await intentSucceeds((await startIntent(bookingId)).paymentIntentId);

    await expect(startPayNow(eventId)).rejects.toMatchObject({
      status: 409,
      code: "NOT_PAYABLE",
    });
  });

  it("paid by Pay Now → PaymentIntent refused", async () => {
    const { eventId, bookingId, lineId } = await book();
    await startPayNow(eventId);
    await sessionPaid(lineId);

    await expect(startIntent(bookingId)).rejects.toMatchObject({
      status: 409,
      code: "NOT_PAYABLE",
    });
  });

  it("partly paid → the PaymentIntent asks only for the rest, Pay Now is refused", async () => {
    const { eventId, bookingId } = await book();
    await PaymentSvc.createPayment({
      bookingId,
      amount: 500,
      currency: "PHP",
      method: "stripe",
      paymentType: "deposit",
      paymentStatus: "paid",
      transactionId: `pi_part_${bookingId}`,
    });

    const { paymentIntentId } = await startIntent(bookingId);
    expect(fake.intents.get(paymentIntentId)!.amount).toBe(55_000);
    await expect(startPayNow(eventId)).rejects.toMatchObject({
      status: 409,
      code: "PAY_REMAINING_FROM_BOOKING",
    });
  });

  it("only the booker can pay, either way", async () => {
    const { eventId, bookingId } = await book();
    // api#899: a stranger's intent is refused as if the booking didn't exist.
    await expect(startIntent(bookingId, stranger)).rejects.toMatchObject({
      status: 404,
    });
    await expect(startPayNow(eventId, stranger)).rejects.toMatchObject({
      status: 403,
    });
  });

  it("a different total from the booking's is refused and told to a person", async () => {
    const { eventId } = await book({ total: 1000 });
    const attention = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    await expect(startPayNow(eventId)).rejects.toMatchObject({
      code: "PAY_REMAINING_FROM_BOOKING",
    });
    expect(attention).toHaveBeenCalledWith(
      "[PAYMENT-ATTENTION] Pay Now bills a different total than the booking",
      expect.stringContaining('"billed":1050'),
    );
    attention.mockRestore();
  });
});

describe("a refused Pay Now changes nothing at Stripe", () => {
  it("a total mismatch leaves the booker's open PaymentIntent as it was", async () => {
    const { eventId, bookingId } = await book({ total: 1000 });
    const { paymentIntentId } = await startIntent(bookingId);
    const attention = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    await expect(startPayNow(eventId)).rejects.toMatchObject({
      code: "PAY_REMAINING_FROM_BOOKING",
    });
    attention.mockRestore();
    expect(fake.intents.get(paymentIntentId)!.status).toBe(
      "requires_payment_method",
    );
    expect((await bookingOf(bookingId)).openPaymentIntentId).toBe(
      paymentIntentId,
    );
  });
});

describe("one attempt at a time: an open PaymentIntent, then Pay Now", () => {
  const withOpenIntent = async () => {
    const booked = await book();
    const { paymentIntentId } = await startIntent(booked.bookingId);
    return { ...booked, intentId: paymentIntentId };
  };

  it("unpaid → cancelled at Stripe, its reference cleared, Pay Now goes ahead", async () => {
    const { eventId, bookingId, intentId } = await withOpenIntent();
    await expect(startPayNow(eventId)).resolves.toBeDefined();
    expect(fake.intents.get(intentId)!.status).toBe("canceled");
    expect((await bookingOf(bookingId)).openPaymentIntentId).toBeNull();
  });

  it("processing → Pay Now refused, the reference kept", async () => {
    const { eventId, bookingId, intentId } = await withOpenIntent();
    fake.intents.get(intentId)!.status = "processing";
    await expect(startPayNow(eventId)).rejects.toMatchObject({
      code: "PAYMENT_IN_PROGRESS",
    });
    expect((await bookingOf(bookingId)).openPaymentIntentId).toBe(intentId);
  });

  it("succeeded but not yet recorded → refused as already paid, the reference kept", async () => {
    const { eventId, bookingId, intentId } = await withOpenIntent();
    fake.intents.get(intentId)!.status = "succeeded";
    await expect(startPayNow(eventId)).rejects.toMatchObject({
      code: "NOT_PAYABLE",
    });
    expect((await bookingOf(bookingId)).openPaymentIntentId).toBe(intentId);
  });

  it("already cancelled → Pay Now goes ahead, the reference cleared", async () => {
    const { eventId, bookingId, intentId } = await withOpenIntent();
    fake.intents.get(intentId)!.status = "canceled";
    await expect(startPayNow(eventId)).resolves.toBeDefined();
    expect((await bookingOf(bookingId)).openPaymentIntentId).toBeNull();
  });

  it("a cancel that times out clears nothing and refuses", async () => {
    const { eventId, bookingId, intentId } = await withOpenIntent();
    fake.cancelFails = true;
    await expect(startPayNow(eventId)).rejects.toMatchObject({
      code: "PAYMENT_IN_PROGRESS",
    });
    expect(fake.intents.get(intentId)!.status).toBe("requires_payment_method");
    expect((await bookingOf(bookingId)).openPaymentIntentId).toBe(intentId);
  });

  it("Stripe unreachable → refused, never started blind", async () => {
    const { eventId, bookingId, intentId } = await withOpenIntent();
    fake.unreachable = true;
    await expect(startPayNow(eventId)).rejects.toMatchObject({
      status: 503,
      code: "PAYMENT_CHECK_FAILED",
    });
    expect((await bookingOf(bookingId)).openPaymentIntentId).toBe(intentId);
  });
});

describe("one attempt at a time: an open Pay Now session, then a PaymentIntent", () => {
  it("open → expired at Stripe, its checkout closed, the PaymentIntent goes ahead", async () => {
    const { eventId, bookingId, lineId } = await book();
    await startPayNow(eventId);
    const checkout = await activeCheckout(lineId);

    await expect(startIntent(bookingId)).resolves.toBeDefined();
    expect(fake.sessions.get(checkout.providerSessionId!)!.status).toBe(
      "expired",
    );
    expect(
      (await prisma.checkout.findUniqueOrThrow({ where: { id: checkout.id } }))
        .status,
    ).toBe("expired");
  });

  it("completed but not yet recorded → refused as already paid", async () => {
    const { eventId, bookingId, lineId } = await book();
    await startPayNow(eventId);
    const checkout = await activeCheckout(lineId);
    Object.assign(fake.sessions.get(checkout.providerSessionId!)!, {
      status: "complete",
      payment_status: "paid",
    });

    await expect(startIntent(bookingId)).rejects.toMatchObject({
      code: "NOT_PAYABLE",
    });
  });
});

describe("taps and races", () => {
  it("a second tap gets the same PaymentIntent back", async () => {
    const { bookingId } = await book();
    const first = await startIntent(bookingId);
    const second = await startIntent(bookingId);
    expect(second.paymentIntentId).toBe(first.paymentIntentId);
  });

  it("saves a new card only after consent, including on an open retry", async () => {
    const { bookingId } = await book();
    const customer = `cus_${run}_save_card`;
    await prisma.user.update({
      where: { id: client },
      data: { stripeCustomerId: customer },
    });

    const first = await PaymentSvc.createPaymentIntent(
      { bookingId },
      { userId: client },
    );
    expect(
      fake.intents.get(first.paymentIntentId)?.setup_future_usage,
    ).toBeUndefined();

    const result = await PaymentSvc.createPaymentIntent(
      { bookingId, saveCard: true },
      { userId: client },
    );
    const intent = fake.intents.get(result.paymentIntentId)!;
    expect(result.paymentIntentId).toBe(first.paymentIntentId);
    expect(intent.customer).toBe(customer);
    expect(intent.setup_future_usage).toBe("on_session");
  });

  it("clears save-card setup when an open payment is retried without consent", async () => {
    const { bookingId } = await book();
    await prisma.user.update({
      where: { id: client },
      data: { stripeCustomerId: `cus_${run}_undo_save` },
    });
    const first = await PaymentSvc.createPaymentIntent(
      { bookingId, saveCard: true },
      { userId: client },
    );

    const retry = await PaymentSvc.createPaymentIntent(
      { bookingId, saveCard: false },
      { userId: client },
    );

    expect(retry.paymentIntentId).toBe(first.paymentIntentId);
    expect(
      fake.intents.get(retry.paymentIntentId)?.setup_future_usage ?? null,
    ).toBeNull();
  });

  it("refuses an opt-out retry if Stripe could not clear save-card setup", async () => {
    const { bookingId } = await book();
    await prisma.user.update({
      where: { id: client },
      data: { stripeCustomerId: `cus_${run}_undo_save_failure` },
    });
    const first = await PaymentSvc.createPaymentIntent(
      { bookingId, saveCard: true },
      { userId: client },
    );
    fake.setupUpdateFails = true;

    await expect(
      PaymentSvc.createPaymentIntent(
        { bookingId, saveCard: false },
        { userId: client },
      ),
    ).rejects.toMatchObject({
      status: 503,
      code: "PAYMENT_SETUP_UPDATE_FAILED",
    });
    expect(fake.intents.get(first.paymentIntentId)?.setup_future_usage).toBe(
      "on_session",
    );
  });

  it("after Pay Now cancelled it, Pay gets a new PaymentIntent, not the cancelled one", async () => {
    const { eventId, bookingId, lineId } = await book();
    const first = await startIntent(bookingId);
    await startPayNow(eventId);
    const checkout = await activeCheckout(lineId);
    // The booker abandons Pay Now; Pay expires it and starts again.
    const again = await startIntent(bookingId);
    expect(again.paymentIntentId).not.toBe(first.paymentIntentId);
    expect(fake.intents.get(again.paymentIntentId)!.status).toBe(
      "requires_payment_method",
    );
    expect(fake.sessions.get(checkout.providerSessionId!)!.status).toBe(
      "expired",
    );
  });

  it("Pay and Pay Now at the same moment leave one attempt that can be paid", async () => {
    const { eventId, bookingId, lineId } = await book();
    await Promise.allSettled([startIntent(bookingId), startPayNow(eventId)]);

    const booking = await bookingOf(bookingId);
    const liveIntents = [...fake.intents.values()].filter(
      (i) => i.metadata.bookingId === bookingId && i.status !== "canceled",
    ).length;
    const liveSessions = (
      await prisma.checkout.findMany({
        where: {
          status: "active",
          invoice: { items: { some: { sourceId: lineId } } },
        },
        select: { providerSessionId: true },
      })
    ).filter(
      (c) =>
        c.providerSessionId &&
        fake.sessions.get(c.providerSessionId)?.status === "open",
    ).length;
    expect(liveIntents + liveSessions).toBe(1);
    expect(booking.status).toBe("pending");
  });
});
