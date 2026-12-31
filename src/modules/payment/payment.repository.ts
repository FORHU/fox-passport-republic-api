import { notFound } from "../../utils/errors";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { bookingCache } from "../../utils/cache-namespaces";
import { publicPayHours } from "../../utils/public-events";
import { RESERVING_TRANSACTION_STATUSES } from "../availability/availability.types";
import BookingRepo from "../booking/booking.repository";
import PayableRepo from "./payable.repository";
import {
  PaymentStatus,
  InvoiceSourceType,
  InvoiceStatus,
  Prisma,
  RefundStatus,
} from "@prisma/client";

/** An invoice still waiting to be paid: the only kind a payment can settle. */
const OPEN_INVOICE_STATUSES: InvoiceStatus[] = [
  InvoiceStatus.pending,
  InvoiceStatus.processing,
  InvoiceStatus.failed,
];

/**
 * A ceiling on the all-payments list, not pagination. Same reasoning as the
 * admin queues: it read the whole table of all time, newest-first, and the
 * screen that calls it renders what it gets.
 */
const PAYMENT_LIMIT = 500;

/**
 * How long a `pending` payment is allowed to sit with no provider callback
 * before `cancelExpiredPayments` sweeps it. Replaces the old per-row
 * `expiresAt` column, which the central-payment `Payment` model no longer
 * carries — every payment here is judged against its own age instead.
 */
export const PENDING_PAYMENT_TTL_MS = 30 * 60 * 1000;

const bookingInvoiceInclude = {
  invoice: {
    include: {
      payer: { select: { id: true, name: true, email: true } },
      items: {
        where: { sourceType: InvoiceSourceType.booking },
        select: { sourceId: true },
      },
    },
  },
} as const;

export default class PaymentRepo {
  /**
   * Retires the cached booking reads, for the same reason `BookingRepo` does:
   * `BookingRepo.findById` includes `payments`, so a payment row changing
   * changes what the booking page says. Wrapped around every write here.
   */
  private static async retiring<T>(write: Promise<T>): Promise<T> {
    const result = await write;
    await bookingCache.invalidateAll();
    return result;
  }

  /**
   * A booking's Invoice, found through the `InvoiceItem` that names it
   * (`sourceType: booking`, `sourceId: bookingId`) — `Payment` carries an
   * `invoiceId` now, not a `bookingId`, so every booking-payment lookup goes
   * through this one level of indirection.
   */
  private static async findInvoiceIdForBooking(
    bookingId: string,
    tx: AppTransactionClient = prisma,
  ): Promise<string | null> {
    const item = await tx.invoiceItem.findFirst({
      where: { sourceType: InvoiceSourceType.booking, sourceId: bookingId },
      select: { invoiceId: true },
    });
    return item?.invoiceId ?? null;
  }

  /**
   * Creates the one-item Invoice a booking's first payment attaches to.
   * Deliberately bypasses `InvoiceSvc.createInvoice`'s pricing engine and
   * double-invoicing guard: a booking's markup and platform fee are already
   * computed onto the `Booking` row itself (`hostMarkup`/`platformFee`)
   * elsewhere in `booking.service.ts`, so running the amount through the
   * pricing engine again here would double-apply the fee. This Invoice is
   * just the ledger row `Payment`s attach to, not a re-pricing.
   */
  private static async createInvoiceForBooking(
    bookingId: string,
    amount: number,
    currency: string,
    tx: AppTransactionClient = prisma,
  ): Promise<string> {
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      select: { userId: true },
    });
    if (!booking) throw notFound("Booking");

    const invoice = await tx.invoice.create({
      data: {
        payerId: booking.userId,
        subtotalAmount: amount,
        discountedSubtotal: amount,
        grossAmount: amount,
        currency,
        status: InvoiceStatus.pending,
        items: {
          create: [
            {
              amount,
              description: `Booking ${bookingId}`,
              sourceType: InvoiceSourceType.booking,
              sourceId: bookingId,
            },
          ],
        },
      },
      select: { id: true },
    });
    return invoice.id;
  }

  /** Reuses a booking's existing Invoice (a retried payment attempt) or creates one. */
  private static async resolveInvoiceId(
    bookingId: string,
    amount: number,
    currency: string,
    tx: AppTransactionClient = prisma,
  ): Promise<string> {
    const existing = await this.findInvoiceIdForBooking(bookingId, tx);
    if (existing) return existing;
    return this.createInvoiceForBooking(bookingId, amount, currency, tx);
  }

  // READ ALL with filters
  static async getAllPayments(
    filters?: {
      bookingId?: string;
      paymentStatus?: PaymentStatus;
    },
    take = PAYMENT_LIMIT,
  ) {
    let invoiceIds: string[] | undefined;
    if (filters?.bookingId) {
      invoiceIds = await PayableRepo.invoiceIdsForBooking(filters.bookingId);
      if (invoiceIds.length === 0) return [];
    }

    return prisma.payment.findMany({
      where: {
        ...(invoiceIds && { invoiceId: { in: invoiceIds } }),
        ...(filters?.paymentStatus && { status: filters.paymentStatus }),
      },
      include: bookingInvoiceInclude,
      orderBy: {
        paidAt: "desc",
      },
      take,
    });
  }

  // READ ONE by ID
  static async getPaymentById(id: string) {
    return prisma.payment.findUnique({
      where: { id: String(id) },
      include: bookingInvoiceInclude,
    });
  }

  // READ ONE by provider reference (was "transaction ID")
  static async getPaymentByTransactionId(providerReference: string) {
    return prisma.payment.findUnique({
      where: { providerReference },
      include: bookingInvoiceInclude,
    });
  }

  // CREATE
  static async createPayment(
    data: {
      bookingId: string;
      amount: number;
      currency: string;
      method: string;
      /**
       * No longer stored — the central `Payment` model has no slot for
       * deposit/full distinction. Kept in the accepted shape so callers don't
       * all need editing too; ignored here.
       */
      paymentType: "deposit" | "full";
      paymentStatus: PaymentStatus;
      transactionId: string;
      /** No longer stored — see `PENDING_PAYMENT_TTL_MS`. Ignored here. */
      expiresAt?: Date;
      paidAt?: Date;
    },
    tx?: AppTransactionClient,
  ) {
    const invoiceId = await this.resolveInvoiceId(
      data.bookingId,
      data.amount,
      data.currency,
      tx,
    );

    const create = async (client: AppTransactionClient) => {
      const created = await client.payment.create({
        data: {
          invoiceId,
          amount: data.amount,
          method: data.method,
          status: data.paymentStatus,
          providerReference: data.transactionId,
          paidAt: data.paidAt,
        },
        include: bookingInvoiceInclude,
      });
      // Recorded already paid (a webhook with no pending payment to
      // settle): its invoice is paid too, as `updatePayment` does (api#705).
      if (data.paymentStatus === PaymentStatus.paid) {
        await this.settleInvoiceIfCovered(created.invoiceId, client);
      }
      return created;
    };
    return tx
      ? create(tx)
      : this.retiring(prisma.$transaction((t) => create(t)));
  }

  // UPDATE
  static async updatePayment(
    id: string,
    data: Partial<{
      paymentStatus: PaymentStatus;
      paidAt?: Date;
    }>,
  ) {
    return this.retiring(
      prisma.$transaction(async (tx) => {
        const updated = await tx.payment.update({
          where: { id: String(id) },
          data: {
            ...(data.paymentStatus ? { status: data.paymentStatus } : {}),
            ...(data.paidAt ? { paidAt: data.paidAt } : {}),
          },
          include: bookingInvoiceInclude,
        });
        if (data.paymentStatus === PaymentStatus.paid) {
          await this.settleInvoiceIfCovered(updated.invoiceId, tx);
        }
        return updated;
      }),
    );
  }

  /**
   * An invoice is paid once its paid payments cover what it bills (api#705).
   * Before this, a booking paid by PaymentIntent kept a `pending` invoice
   * next to its `paid` payment, so anything reading `invoices.status`
   * counted it as still owed. Only an invoice still open moves: a
   * refunded, cancelled or already paid one is left as it is. Idempotent.
   */
  static async settleInvoiceIfCovered(
    invoiceId: string | null | undefined,
    tx: AppTransactionClient = prisma,
  ): Promise<boolean> {
    if (!invoiceId) return false;
    const invoice = await tx.invoice.findUnique({
      where: { id: invoiceId },
      select: { grossAmount: true, status: true },
    });
    if (!invoice || !OPEN_INVOICE_STATUSES.includes(invoice.status)) {
      return false;
    }
    const paid = await tx.payment.aggregate({
      _sum: { amount: true },
      where: { invoiceId, status: PaymentStatus.paid },
    });
    if ((paid._sum.amount ?? new Prisma.Decimal(0)).lt(invoice.grossAmount)) {
      return false;
    }
    const moved = await tx.invoice.updateMany({
      where: { id: invoiceId, status: { in: OPEN_INVOICE_STATUSES } },
      data: { status: InvoiceStatus.paid },
    });
    return moved.count > 0;
  }

  /**
   * An event checkout bills a booking's lines on an invoice of its own, so
   * the placeholder invoice `bookFromTemplate` opened for the same booking
   * (one `booking` item, a `pending` payment) is superseded once the
   * checkout's invoice is paid (api#705). It is cancelled with its open
   * payments, never deleted, and only while nothing was paid against it.
   */
  static async retireSupersededBookingInvoices(
    bookingId: string,
    paidInvoiceId: string,
  ): Promise<number> {
    return this.retiring(
      prisma.$transaction(async (tx) => {
        const placeholders = await tx.invoice.findMany({
          where: {
            id: { not: paidInvoiceId },
            status: { in: OPEN_INVOICE_STATUSES },
            items: {
              some: {
                sourceType: InvoiceSourceType.booking,
                sourceId: bookingId,
              },
            },
            payments: { none: { status: PaymentStatus.paid } },
          },
          select: { id: true },
        });
        if (placeholders.length === 0) return 0;
        const ids = placeholders.map((i) => i.id);
        await tx.payment.updateMany({
          where: {
            invoiceId: { in: ids },
            status: { in: [PaymentStatus.pending, PaymentStatus.failed] },
          },
          data: { status: PaymentStatus.cancelled },
        });
        const moved = await tx.invoice.updateMany({
          where: { id: { in: ids }, status: { in: OPEN_INVOICE_STATUSES } },
          data: { status: InvoiceStatus.cancelled },
        });
        return moved.count;
      }),
    );
  }

  /** Writes for the Stripe webhook (`PaymentSvc.handleStripeEvent`). */
  static async setTransactionId(id: string, providerReference: string) {
    return this.retiring(
      prisma.payment.update({ where: { id }, data: { providerReference } }),
    );
  }

  /**
   * The payment a succeeded PaymentIntent settles: the one that already holds
   * its id, else the booking's unpaid one, which takes the id here. Null when
   * there is none, and the caller creates it.
   *
   * The page and Stripe's webhook report the same charge at the same moment.
   * They take turns on the booking's row, and the id is stored before anything
   * is marked paid, so the second always finds the first one's payment.
   */
  static async claimForIntent(bookingId: string, intentId: string) {
    return this.retiring(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
        const recorded = await tx.payment.findUnique({
          where: { providerReference: intentId },
        });
        if (recorded) return recorded;
        const payments = await this.getBookingPayments(
          bookingId,
          undefined,
          tx,
        );
        // A declined attempt left its payment `failed`; the retry that
        // succeeds settles it rather than recording a second one.
        const open =
          payments.find((p) => p.status === PaymentStatus.pending) ??
          payments.find((p) => p.status === PaymentStatus.failed);
        if (!open) return null;
        return tx.payment.update({
          where: { id: open.id },
          data: { providerReference: intentId, method: "stripe" },
        });
      }),
    );
  }

  /**
   * Stripe declined the payment. Only a `pending` payment moves: a success
   * that was already recorded is never undone by a late failure event. The
   * booking stays as it was (unpaid); a retry that succeeds settles the
   * payment through `PaymentSvc.settleSucceededIntent` (api#362).
   */
  static async markFailed(id: string) {
    return this.retiring(
      prisma.payment.updateMany({
        where: { id, status: PaymentStatus.pending },
        data: { status: PaymentStatus.failed },
      }),
    );
  }

  /**
   * A refund went through: `refunded` when nothing is left to give back, else
   * `partially_refunded` (api#362; before, any refund marked it `refunded`).
   * A payment already `refunded` is never moved back: payouts count
   * `partially_refunded` as money kept. A partial refund only moves a `paid`
   * payment.
   */
  static async markRefundStatus(id: string, full: boolean) {
    return this.retiring(
      prisma.payment.updateMany({
        where: full
          ? { id, status: { not: PaymentStatus.refunded } }
          : { id, status: PaymentStatus.paid },
        data: {
          status: full
            ? PaymentStatus.refunded
            : PaymentStatus.partially_refunded,
        },
      }),
    );
  }

  /**
   * Holds payments until the transaction ends, so what was refunded from them
   * is counted once every other refund of them is recorded (api#930). Taken
   * after a booking's or a line's lock, never before.
   */
  static async lockPayments(ids: string[], tx: AppTransactionClient) {
    if (ids.length === 0) return;
    await tx.$executeRaw`SELECT id FROM payments WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
  }

  /**
   * `markRefundStatus` from our own Refund records: full once the succeeded
   * refunds add up to the payment's amount.
   */
  static async markRefundStatusFromRefunds(id: string) {
    const [payment, refunded] = await Promise.all([
      prisma.payment.findUnique({ where: { id }, select: { amount: true } }),
      prisma.refund.aggregate({
        where: { paymentId: id, status: RefundStatus.succeeded },
        _sum: { amount: true },
      }),
    ]);
    const total = refunded?._sum?.amount;
    if (!payment || !total || total.lte(0)) return { count: 0 };
    return this.markRefundStatus(id, total.gte(payment.amount));
  }

  // Check if payment exists
  static async paymentExists(id: string) {
    const payment = await prisma.payment.findUnique({
      where: { id: String(id) },
      select: { id: true },
    });
    return !!payment;
  }

  // Check if a provider reference is already in use
  static async transactionIdExists(
    providerReference: string,
    tx: AppTransactionClient = prisma,
  ) {
    const payment = await tx.payment.findUnique({
      where: { providerReference },
      select: { id: true },
    });
    return !!payment;
  }

  // Get booking payments
  /**
   * One booking's payments, on every invoice that bills it: its own
   * (`booking` item) and the event checkout's (its venue, gear and service
   * lines). Looking at the `booking` invoice alone missed a Pay Now
   * payment, so a cancel refunded nothing (api#663, audit INT-02).
   *
   * Bounded too, though a booking realistically holds two or three - a
   * deposit, a balance, and whatever Stripe retried. The cap is there so that
   * a runaway retry loop cannot turn the booking page into a thousand-row
   * response.
   */
  static async getBookingPayments(
    bookingId: string,
    take = PAYMENT_LIMIT,
    tx: AppTransactionClient = prisma,
  ) {
    const invoiceIds = await PayableRepo.invoiceIdsForBooking(bookingId, tx);
    if (invoiceIds.length === 0) return [];

    return tx.payment.findMany({
      where: { invoiceId: { in: invoiceIds } },
      orderBy: {
        createdAt: "desc",
      },
      take,
    });
  }

  // Lazy cancellation of expired (long-stale-pending) payments
  static async cancelExpiredPayments() {
    const cutoff = new Date(Date.now() - PENDING_PAYMENT_TTL_MS);

    // 1. Find stale pending payments, and the bookings they belong to via
    // their invoice's `booking`-sourced InvoiceItem. A `failed` payment (a
    // declined card, api#362) is still unpaid and goes the same way, or a
    // booking abandoned after a decline would stay pending forever.
    const expiredPayments = await prisma.payment.findMany({
      where: {
        status: { in: [PaymentStatus.pending, PaymentStatus.failed] },
        createdAt: { lt: cutoff },
        invoice: { isNot: null },
      },
      select: {
        id: true,
        invoice: {
          select: {
            items: {
              where: { sourceType: InvoiceSourceType.booking },
              select: { sourceId: true },
            },
          },
        },
      },
    });

    if (expiredPayments.length === 0)
      return { cancelled: 0, eventIds: [], bookings: [] };

    const bookingsOf = (p: (typeof expiredPayments)[number]) =>
      p.invoice?.items.map((i) => i.sourceId) ?? [];
    const held = await this.heldBookingIds(expiredPayments.flatMap(bookingsOf));
    const lapsed = expiredPayments.filter(
      (p) => !bookingsOf(p).some((id) => held.has(id)),
    );
    if (lapsed.length === 0)
      return { cancelled: 0, eventIds: [], bookings: [] };

    const paymentIds = lapsed.map((p) => p.id);
    const bookingIds = [...new Set(lapsed.flatMap(bookingsOf))];

    // The Events of the bookings about to be cancelled, so the caller can
    // re-derive their status; a bulk write never passes through BookingSvc.
    const bookings = await prisma.booking.findMany({
      where: { id: { in: bookingIds }, status: "pending" },
      select: {
        id: true,
        userId: true,
        eventId: true,
        startAt: true,
        event: { select: { name: true } },
      },
    });

    // 2. Cancel each booking that is still unpaid, with the dates it holds,
    // then the payments: if this stops halfway, the payments are still found
    // by the next sweep.
    // The ones this sweep closed, not paid or cancelled in the meantime.
    const closed: typeof bookings = [];
    for (const booking of bookings) {
      if (await BookingRepo.cancelUnpaid(booking.id)) closed.push(booking);
    }
    await this.retiring(
      prisma.payment.updateMany({
        where: {
          id: { in: paymentIds },
          // Not one that was paid in the meantime.
          status: { in: [PaymentStatus.pending, PaymentStatus.failed] },
        },
        data: { status: PaymentStatus.cancelled },
      }),
    );

    return {
      cancelled: lapsed.length,
      eventIds: [...new Set(bookings.map((b) => b.eventId))],
      bookings: closed,
    };
  }

  /**
   * Of `bookingIds`, those an unpaid payment must not cancel yet (api#539):
   * a line still waits for its owner or Supplier (its own deadline ends that,
   * see ConfirmationDeadlineSweepSvc), or the answers are in, something is
   * left to pay for, and the time to pay (`expiresAt`) isn't over.
   */
  private static async heldBookingIds(bookingIds: string[]) {
    const onAnyLine = (
      line: Prisma.EventAssetTransactionWhereInput &
        Prisma.EventServiceTransactionWhereInput &
        Prisma.EventVenueTransactionWhereInput,
    ): Prisma.BookingWhereInput => ({
      OR: [
        { assetTransactions: { some: line } },
        { serviceTransactions: { some: line } },
        { venueTransactions: { some: line } },
      ],
    });
    // A public request that ended after this still leaves time to decide.
    const decideFrom = new Date(Date.now() - publicPayHours() * 3_600_000);
    const held = await prisma.booking.findMany({
      where: {
        id: { in: bookingIds },
        status: "pending",
        OR: [
          onAnyLine({
            status: "pending_provider_confirmation",
            included: true,
          }),
          // A public event waiting for the owner to agree, or in the time to
          // pay after they did (api#578); its own sweep ends both.
          {
            publicAgreements: {
              some: { status: { in: ["pending", "countered"] } },
            },
          },
          { publicListing: { is: { payBy: { gt: new Date() } } } },
          // Or after it ended (a no, or no answer): the time to book it as
          // private or ask again. The agreement sweep cancels it after that,
          // and tells the citizen; past it, this sweep may too (public events
          // switched off stops the other one).
          {
            publicListing: { is: null },
            publicAgreements: {
              some: {
                status: { in: ["declined", "expired"] },
                OR: [
                  { answeredAt: { gt: decideFrom } },
                  { answeredAt: null, deadlineAt: { gt: decideFrom } },
                ],
              },
            },
          },
          {
            expiresAt: { gt: new Date() },
            AND: [
              onAnyLine({
                status: { in: ["approved", "rejected"] },
                confirmationDeadline: { not: null },
                included: true,
              }),
              onAnyLine({
                status: { in: [...RESERVING_TRANSACTION_STATUSES] },
                included: true,
              }),
            ],
          },
        ],
      },
      select: { id: true },
    });
    return new Set(held.map((b) => b.id));
  }
}
