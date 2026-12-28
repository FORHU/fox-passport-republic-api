import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  vi,
} from "vitest";
import "./setup";
import { prisma, AppTransactionClient } from "../src/utils/prisma";

const stripe = vi.hoisted(() => ({
  refund: vi.fn(async () => ({
    id: `re_${Math.random().toString(36).slice(2)}`,
    status: "succeeded",
  })),
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));
vi.mock("../src/utils/emails/cancellation", () => ({
  sendBookingCancelledEmail: vi.fn().mockResolvedValue(true),
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { cancel: vi.fn(), create: vi.fn(), retrieve: vi.fn() };
    refunds = { create: stripe.refund };
    transfers = { createReversal: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));

import BookingSvc from "../src/modules/booking/booking.service";
import BookingRepo from "../src/modules/booking/booking.repository";
import HostDecline from "../src/modules/booking/booking-host-decline.service";
import EventCheckoutSvc from "../src/modules/payment/event-checkout.service";
import InvoiceSvc from "../src/modules/payment/invoice.service";
import PaymentRepo from "../src/modules/payment/payment.repository";
import PayableRepo from "../src/modules/payment/payable.repository";

/**
 * A payment, or a moved date, that lands while a cancellation is under way
 * (api#953): after it looked, before it held the booking. The money is
 * refunded by the normal rules, or the cancellation stops and says so.
 */
describe("a payment that lands during a cancellation (database)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  let owner: string, citizen: string, venueId: string, policyId: string;
  let day = 20;
  let refs = 0;

  const makeUser = async (name: string) =>
    (
      await prisma.user.create({
        data: {
          email: `paidduring_${name}_${run}@test.com`,
          password: "pw",
          name,
          isEmailVerified: true,
        },
      })
    ).id;

  /** An unpaid venue booking on its own day, with its own open payment. */
  const unpaidBooking = async () => {
    const start = new Date(Date.now() + (day += 3) * 24 * HOUR);
    const { id, eventId } = await BookingSvc.createBooking({
      userId: citizen,
      venueId,
      guestCount: 5,
      startDate: start,
      endDate: new Date(start.getTime() + 6 * HOUR),
    });
    const { invoiceId } = await prisma.invoiceItem.findFirstOrThrow({
      where: { sourceId: id },
      select: { invoiceId: true },
    });
    const payment = await prisma.payment.findFirstOrThrow({
      where: { invoiceId },
    });
    await prisma.payment.update({
      where: { id: payment.id },
      data: { providerReference: `pi_${run}_${++refs}` },
    });
    return { id, eventId, start, invoiceId, payment };
  };
  type Booked = Awaited<ReturnType<typeof unpaidBooking>>;

  const pay = async (b: Booked) => {
    await prisma.payment.update({
      where: { id: b.payment.id },
      data: { status: "paid", paidAt: new Date() },
    });
    await prisma.invoice.update({
      where: { id: b.invoiceId },
      data: { status: "paid" },
    });
  };
  const paidBooking = async () => {
    const b = await unpaidBooking();
    await pay(b);
    await prisma.booking.update({
      where: { id: b.id },
      data: { status: "confirmed" },
    });
    return b;
  };

  /** The event checkout's open invoice, for the booking's venue line. */
  const lineInvoice = async (b: Booked) => {
    const line = await prisma.eventVenueTransaction.findFirstOrThrow({
      where: { bookingId: b.id },
    });
    return InvoiceSvc.createInvoice({
      payerId: citizen,
      items: [
        {
          amount: 1000,
          description: "Venue",
          sourceType: "event_venue_transaction" as never,
          sourceId: line.id,
        },
      ],
    });
  };
  /** As the checkout webhook does it, in its own order. */
  const payLines = async (invoiceId: string, tx: AppTransactionClient) => {
    await tx.$executeRaw`SELECT id FROM invoices WHERE id = ${invoiceId} FOR UPDATE`;
    await tx.payment.create({
      data: {
        invoiceId,
        amount: 1000,
        method: "card",
        status: "paid",
        paidAt: new Date(),
        providerReference: `pi_${run}_${++refs}`,
      },
    });
    await tx.invoice.update({
      where: { id: invoiceId },
      data: { status: "paid" },
    });
  };

  /** Runs `then` right after the cancellation first looked at the payments. */
  const afterItLooked = (
    look: "getBookingPayments" | "refundablePayments",
    then: () => Promise<unknown>,
  ) => {
    const on = (look === "getBookingPayments"
      ? PaymentRepo
      : PayableRepo) as unknown as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
    const real = on[look].bind(on);
    vi.spyOn(on, look).mockImplementationOnce(async (...args) => {
      const seen = await real(...args);
      await then();
      return seen;
    });
  };

  /**
   * Starts `act` while another transaction is between `first` and `last`, once
   * `act` waits for it. A deadlock would fail one of the two.
   */
  const during = async <T>(
    first: (tx: AppTransactionClient) => Promise<unknown>,
    act: () => Promise<T>,
    last: (tx: AppTransactionClient) => Promise<unknown>,
  ): Promise<PromiseSettledResult<T>> => {
    let acting: Promise<PromiseSettledResult<T>[]> | undefined;
    await prisma.$transaction(
      async (tx) => {
        await first(tx);
        acting = Promise.allSettled([act()]);
        for (let i = 0; ; i++) {
          const [{ waiting }] = await tx.$queryRaw<{ waiting: number }[]>`
            SELECT count(*)::int AS waiting FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
          if (waiting > 0) break;
          if (i > 200) throw new Error("The action never waited");
          await new Promise((r) => setTimeout(r, 25));
        }
        await last(tx);
      },
      { timeout: 15_000 },
    );
    return (await acting!)[0];
  };

  const now = async (b: Booked) => {
    const [booking, line, payment, event, refunds] = await Promise.all([
      prisma.booking.findUniqueOrThrow({ where: { id: b.id } }),
      prisma.eventVenueTransaction.findFirstOrThrow({
        where: { bookingId: b.id },
      }),
      prisma.payment.findUniqueOrThrow({ where: { id: b.payment.id } }),
      prisma.event.findUniqueOrThrow({ where: { id: b.eventId } }),
      prisma.refund.findMany({ where: { bookingId: b.id } }),
    ]);
    return {
      booking: booking.status,
      line: line.status,
      payment: payment.status,
      event: event.eventStatus,
      refunded: refunds.map((r) => r.amount.toNumber()),
    };
  };
  const invoiceStatus = async (id: string) =>
    (await prisma.invoice.findUniqueOrThrow({ where: { id } })).status;

  beforeAll(async () => {
    owner = await makeUser("owner");
    citizen = await makeUser("citizen");
    policyId = (
      await prisma.cancellationPolicy.create({
        data: {
          name: `Paid during ${run}`,
          rules: {
            create: [
              { hoursBeforeEvent: 240, refundPercent: 100 },
              { hoursBeforeEvent: 24, refundPercent: 50 },
            ],
          },
        },
      })
    ).id;
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: owner,
          category: "indoor",
          name: `Paid during hall ${run}`,
          description: "d",
          capacity: 10,
          price: 1000,
          billingRate: "daily",
          address: "1 Test Street",
          city: "Manila",
          country: "Philippines",
          status: "available",
          cancellationPolicyId: policyId,
        },
      })
    ).id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    const bookings = await prisma.booking.findMany({
      where: { userId: citizen },
      select: { id: true, eventId: true },
    });
    const ids = bookings.map((b) => b.id);
    const eventIds = bookings.map((b) => b.eventId);
    const invoices = { invoice: { payerId: citizen } };
    await prisma.refund.deleteMany({
      where: { OR: [{ bookingId: { in: ids } }, { payment: invoices }] },
    });
    await prisma.payment.deleteMany({ where: invoices });
    await prisma.invoiceItem.deleteMany({ where: invoices });
    await prisma.invoice.deleteMany({ where: { payerId: citizen } });
    await prisma.eventVenueTransaction.deleteMany({
      where: { eventId: { in: eventIds } },
    });
    await prisma.booking.deleteMany({ where: { id: { in: ids } } });
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.venue.deleteMany({ where: { id: venueId } });
    await prisma.cancellationPolicy.deleteMany({ where: { id: policyId } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, citizen] } } });
  });

  describe("the citizen cancels", () => {
    it("refunds a payment that landed after it looked", async () => {
      const b = await unpaidBooking();
      afterItLooked("getBookingPayments", () => pay(b));

      const out = await BookingSvc.cancelWithRefunds(b.id, citizen);

      const after = await now(b);
      expect(after.booking).toBe("cancelled");
      expect(after.line).toBe("cancelled");
      expect(after.payment).not.toBe("cancelled");
      expect(after.refunded).toEqual([b.payment.amount.toNumber()]);
      expect(out.refunds).toHaveLength(1);
    });

    it("waits for a payment being saved, refunds it, and doesn't deadlock", async () => {
      const b = await unpaidBooking();
      const out = await during(
        (tx) =>
          tx.payment.update({
            where: { id: b.payment.id },
            data: { status: "paid", paidAt: new Date() },
          }),
        () => BookingSvc.cancelWithRefunds(b.id, citizen),
        (tx) =>
          tx.invoice.update({
            where: { id: b.invoiceId },
            data: { status: "paid" },
          }),
      );

      expect(out.status).toBe("fulfilled");
      expect(await now(b)).toMatchObject({
        booking: "cancelled",
        refunded: [b.payment.amount.toNumber()],
      });
    });

    it("refunds what the event checkout collected meanwhile", async () => {
      const b = await unpaidBooking();
      const invoice = await lineInvoice(b);
      const out = await during(
        (tx) => payLines(invoice.id, tx),
        () => BookingSvc.cancelWithRefunds(b.id, citizen),
        async () => {},
      );

      expect(out.status).toBe("fulfilled");
      const after = await now(b);
      expect(after.booking).toBe("cancelled");
      expect(after.refunded).toEqual([1000]);
    });

    it("still cancels an unpaid booking without a refund", async () => {
      const b = await unpaidBooking();
      const out = await BookingSvc.cancelWithRefunds(b.id, citizen);
      expect(out.refunds).toEqual([]);
      expect(await now(b)).toMatchObject({
        booking: "cancelled",
        line: "cancelled",
        payment: "cancelled",
        refunded: [],
      });
    });

    it("frees the dates of a confirmed booking nothing was paid for", async () => {
      const b = await unpaidBooking();
      await prisma.booking.update({
        where: { id: b.id },
        data: { status: "confirmed" },
      });
      const out = await BookingSvc.cancelWithRefunds(b.id, citizen);
      expect(out.refunds).toEqual([]);
      expect(await now(b)).toMatchObject({
        booking: "cancelled",
        line: "cancelled",
        payment: "cancelled",
      });
    });

    it("refunds by the date the booking was moved to meanwhile", async () => {
      const b = await paidBooking();
      // 100% where it was, 50% where it is now.
      afterItLooked("getBookingPayments", () =>
        prisma.booking.update({
          where: { id: b.id },
          data: { startAt: new Date(Date.now() + 100 * HOUR) },
        }),
      );

      await BookingSvc.cancelWithRefunds(b.id, citizen);

      expect((await now(b)).refunded).toEqual([
        b.payment.amount.toNumber() / 2,
      ]);
    });

    it("stops when the booking was moved to a time that has started", async () => {
      const b = await paidBooking();
      const before = await now(b);
      afterItLooked("getBookingPayments", () =>
        prisma.booking.update({
          where: { id: b.id },
          data: { startAt: new Date(Date.now() - HOUR) },
        }),
      );

      await expect(BookingSvc.cancelWithRefunds(b.id, citizen)).rejects.toThrow(
        /already started/,
      );
      expect(await now(b)).toEqual(before);
    });
  });

  describe("the host declines", () => {
    it("stops when a payment landed after it looked", async () => {
      const b = await unpaidBooking();
      const before = await now(b);
      afterItLooked("getBookingPayments", () => pay(b));

      await expect(HostDecline.decline(b.id, owner)).rejects.toMatchObject({
        code: "DECLINE_AFTER_PAYMENT",
      });
      expect(await now(b)).toEqual({ ...before, payment: "paid" });
    });

    it("waits for a payment being saved, then stops", async () => {
      const b = await unpaidBooking();
      const before = await now(b);
      const out = await during(
        (tx) =>
          tx.payment.update({
            where: { id: b.payment.id },
            data: { status: "paid", paidAt: new Date() },
          }),
        () => HostDecline.decline(b.id, owner),
        (tx) =>
          tx.invoice.update({
            where: { id: b.invoiceId },
            data: { status: "paid" },
          }),
      );
      expect(out).toMatchObject({
        status: "rejected",
        reason: { code: "DECLINE_AFTER_PAYMENT" },
      });
      expect(await now(b)).toEqual({ ...before, payment: "paid" });
    });
  });

  describe("an unpaid event is cancelled", () => {
    it("stops when a booking was paid after it looked, and refunds it the next time", async () => {
      const b = await unpaidBooking();
      const before = await now(b);
      afterItLooked("refundablePayments", () => pay(b));

      await expect(
        EventCheckoutSvc.cancelEvent(b.eventId, citizen),
      ).rejects.toMatchObject({ status: 409 });
      expect(await now(b)).toEqual({ ...before, payment: "paid" });

      await EventCheckoutSvc.cancelEvent(b.eventId, citizen);
      expect(await now(b)).toMatchObject({
        booking: "cancelled",
        event: "cancelled",
        refunded: [b.payment.amount.toNumber()],
      });
    });

    it("waits for its checkout being paid, then stops and leaves the invoice paid", async () => {
      const b = await unpaidBooking();
      const invoice = await lineInvoice(b);
      const before = await now(b);

      const out = await during(
        (tx) => payLines(invoice.id, tx),
        () => EventCheckoutSvc.cancelEvent(b.eventId, citizen),
        async () => {},
      );

      expect(out).toMatchObject({
        status: "rejected",
        reason: { status: 409 },
      });
      expect(await now(b)).toEqual(before);
      expect(await invoiceStatus(invoice.id)).toBe("paid");
    });

    it("still cancels one nobody paid, with its invoice", async () => {
      const b = await unpaidBooking();
      const invoice = await lineInvoice(b);
      await EventCheckoutSvc.cancelEvent(b.eventId, citizen);
      expect(await now(b)).toMatchObject({
        booking: "cancelled",
        line: "cancelled",
        event: "cancelled",
      });
      expect(await invoiceStatus(invoice.id)).toBe("cancelled");
    });
  });

  it("never closes a booking that holds money as unpaid", async () => {
    const b = await unpaidBooking();
    await pay(b);
    const before = await now(b);
    expect(await BookingRepo.cancelUnpaid(b.id)).toBe(false);
    expect(await now(b)).toEqual(before);
  });

  it("never cancels an invoice that was just paid", async () => {
    const b = await unpaidBooking();
    const out = await during(
      (tx) =>
        tx.invoice.update({
          where: { id: b.invoiceId },
          data: { status: "paid" },
        }),
      () => InvoiceSvc.cancelInvoice(b.invoiceId),
      async () => {},
    );
    expect(out.status).toBe("rejected");
    expect(await invoiceStatus(b.invoiceId)).toBe("paid");
  });
});
