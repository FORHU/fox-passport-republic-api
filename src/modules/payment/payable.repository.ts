import {
  BookingStatus,
  InvoiceSourceType,
  InvoiceStatus,
  ItemBookingStatus,
  PaymentStatus,
  Prisma,
} from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { currencyForCountry, DEFAULT_CURRENCY } from "../../utils/currency";

/**
 * A booking of any kind as its payment needs it (api#559): who made it,
 * whether it can still be paid, its total and what is paid, where it happens
 * and the currencies its listings are priced in.
 */
export type Payable = {
  kind: "event" | "asset" | "service";
  id: string;
  userId: string;
  open: boolean;
  total: number;
  paid: number;
  /** Where it happens: the event's place or venue, else the listing's. */
  country: string | null;
  /** Gear and services carry a price currency; venues have none. */
  listingCurrencies: string[];
  priceReview: unknown | null;
};

const sum = (rows: { amount: { toNumber(): number } }[]) =>
  rows.reduce((total, r) => total + r.amount.toNumber(), 0);

export default class PayableRepo {
  static async find(
    id: string,
    db: AppTransactionClient = prisma,
  ): Promise<Payable | null> {
    const booking = await db.booking.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        status: true,
        totalAmount: true,
        supplierWithdrawalPriceReview: true,
        event: { select: { place: { select: { country: true } } } },
        venueTransactions: {
          where: { included: true },
          select: { venue: { select: { country: true } } },
        },
        assetTransactions: {
          where: { included: true },
          select: { asset: { select: { currency: true } } },
        },
        serviceTransactions: {
          where: { included: true },
          select: { service: { select: { currency: true } } },
        },
      },
    });
    if (booking) {
      return {
        kind: "event",
        id: booking.id,
        userId: booking.userId,
        open: booking.status === BookingStatus.pending,
        total: booking.totalAmount.toNumber(),
        paid: await PayableRepo.paidForBooking(booking.id, undefined, db),
        country:
          booking.event?.place?.country ??
          booking.venueTransactions[0]?.venue.country ??
          null,
        listingCurrencies: [
          ...booking.assetTransactions.map((t) => t.asset.currency),
          ...booking.serviceTransactions.map((t) => t.service.currency),
        ],
        priceReview: booking.supplierWithdrawalPriceReview,
      };
    }

    const paid = {
      where: {
        status: {
          in: [PaymentStatus.paid, PaymentStatus.partially_refunded],
        },
      },
    };
    const gear = await db.assetBooking.findUnique({
      where: { id },
      select: {
        userId: true,
        status: true,
        paymentStatus: true,
        totalAmount: true,
        asset: { select: { country: true, currency: true } },
        payments: { ...paid, select: { amount: true } },
      },
    });
    if (gear) {
      return {
        kind: "asset",
        id,
        userId: gear.userId,
        open: isItemOpen(gear),
        total: gear.totalAmount.toNumber(),
        paid: sum(gear.payments),
        country: gear.asset.country,
        listingCurrencies: [gear.asset.currency],
        priceReview: null,
      };
    }

    const service = await db.serviceBooking.findUnique({
      where: { id },
      select: {
        userId: true,
        status: true,
        paymentStatus: true,
        totalAmount: true,
        service: { select: { country: true, currency: true } },
        payments: { ...paid, select: { amount: true } },
      },
    });
    if (service) {
      return {
        kind: "service",
        id,
        userId: service.userId,
        open: isItemOpen(service),
        total: service.totalAmount.toNumber(),
        paid: sum(service.payments),
        country: service.service.country,
        listingCurrencies: [service.service.currency],
        priceReview: null,
      };
    }
    return null;
  }

  /**
   * What has cleared on an event booking, refunds not counted, from every way
   * of paying it (api#562): its own invoice (the booking payment) and the
   * invoices of its lines (the event checkout). One ledger, so no way of
   * paying can charge what another already collected. Without the payment of
   * [exceptReference], when given, so a payment being judged is not counted
   * against itself.
   */
  static async paidForBooking(
    bookingId: string,
    exceptReference?: string,
    tx: AppTransactionClient = prisma,
  ): Promise<number> {
    const invoiceIds = await PayableRepo.invoiceIdsForBooking(bookingId, tx);
    if (invoiceIds.length === 0) return 0;
    return sum(
      await tx.payment.findMany({
        where: {
          invoiceId: { in: invoiceIds },
          status: {
            in: [PaymentStatus.paid, PaymentStatus.partially_refunded],
          },
          ...(exceptReference
            ? {
                OR: [
                  { providerReference: null },
                  { providerReference: { not: exceptReference } },
                ],
              }
            : {}),
        },
        select: { amount: true },
      }),
    );
  }

  /**
   * The payments of an event booking that still hold money, from every way of
   * paying it, newest first: a part refund leaves the rest to give back.
   * `also` adds the ones with another status, such as those fully refunded.
   */
  static async refundablePayments(
    bookingIds: readonly string[],
    tx: AppTransactionClient = prisma,
    also: readonly PaymentStatus[] = [],
  ) {
    const invoiceIds = (
      await Promise.all(
        bookingIds.map((id) => PayableRepo.invoiceIdsForBooking(id, tx)),
      )
    ).flat();
    if (invoiceIds.length === 0) return [];
    return tx.payment.findMany({
      where: {
        invoiceId: { in: invoiceIds },
        status: {
          in: [PaymentStatus.paid, PaymentStatus.partially_refunded, ...also],
        },
      },
      orderBy: { paidAt: "desc" },
    });
  }

  /**
   * `refundablePayments`, once every payment being saved for these bookings is
   * in (api#953). The caller holds the bookings and their lines. Taken in the
   * order each payment is saved in, so the two can't deadlock: the event
   * checkout holds its invoice before the payment, a booking's own payment is
   * held before its invoice. `also` holds more invoices of the first kind.
   */
  static async settledPayments(
    bookingIds: readonly string[],
    tx: AppTransactionClient,
    also: readonly string[] = [],
  ) {
    const ids = [...also];
    for (const id of bookingIds) {
      ids.push(...(await PayableRepo.invoiceIdsForBooking(id, tx)));
    }
    if (ids.length === 0) return [];
    const own = (
      await tx.invoiceItem.findMany({
        where: {
          invoiceId: { in: ids },
          sourceType: InvoiceSourceType.booking,
        },
        select: { invoiceId: true },
      })
    ).map((i) => i.invoiceId);
    const ofLines = ids.filter((id) => !own.includes(id));
    if (ofLines.length > 0) {
      await tx.$executeRaw`SELECT id FROM invoices WHERE id IN (${Prisma.join(ofLines)}) ORDER BY id FOR UPDATE`;
    }
    if (own.length > 0) {
      await tx.$executeRaw`SELECT id FROM payments WHERE "invoiceId" IN (${Prisma.join(own)}) ORDER BY id FOR UPDATE`;
      await tx.$executeRaw`SELECT id FROM invoices WHERE id IN (${Prisma.join(own)}) ORDER BY id FOR UPDATE`;
    }
    return PayableRepo.refundablePayments(bookingIds, tx);
  }

  /**
   * Every invoice that bills an event booking: its own (`booking`) and any
   * that bill its venue, gear or service lines (the event checkout).
   */
  static async invoiceIdsForBooking(
    bookingId: string,
    tx: AppTransactionClient = prisma,
  ): Promise<string[]> {
    const where = { bookingId };
    const select = { id: true };
    const [venues, assets, services] = await Promise.all([
      tx.eventVenueTransaction.findMany({ where, select }),
      tx.eventAssetTransaction.findMany({ where, select }),
      tx.eventServiceTransaction.findMany({ where, select }),
    ]);
    const lines = (
      sourceType: InvoiceSourceType,
      rows: { id: string }[],
    ): Prisma.InvoiceItemWhereInput[] =>
      rows.length
        ? [{ sourceType, sourceId: { in: rows.map((r) => r.id) } }]
        : [];
    const items = await tx.invoiceItem.findMany({
      where: {
        OR: [
          { sourceType: InvoiceSourceType.booking, sourceId: bookingId },
          ...lines(InvoiceSourceType.event_venue_transaction, venues),
          ...lines(InvoiceSourceType.event_asset_transaction, assets),
          ...lines(InvoiceSourceType.event_service_transaction, services),
        ],
      },
      select: { invoiceId: true },
      distinct: ["invoiceId"],
    });
    return items.map((i) => i.invoiceId);
  }

  /**
   * The booking an invoice bills, if it bills one: through a `booking` item
   * or one of its lines. Partnership and sponsorship invoices bill none.
   */
  static async bookingIdForInvoice(
    invoiceId: string,
    tx: AppTransactionClient = prisma,
  ): Promise<string | null> {
    const items = await tx.invoiceItem.findMany({
      where: { invoiceId },
      select: { sourceType: true, sourceId: true },
    });
    for (const { sourceType, sourceId } of items) {
      if (sourceType === InvoiceSourceType.booking) return sourceId;
      const where = { where: { id: sourceId }, select: { bookingId: true } };
      const line =
        sourceType === InvoiceSourceType.event_venue_transaction
          ? await tx.eventVenueTransaction.findUnique(where)
          : sourceType === InvoiceSourceType.event_asset_transaction
            ? await tx.eventAssetTransaction.findUnique(where)
            : sourceType === InvoiceSourceType.event_service_transaction
              ? await tx.eventServiceTransaction.findUnique(where)
              : null;
      if (line?.bookingId) return line.bookingId;
    }
    return null;
  }

  /**
   * The currency the client was charged in for what a payout pays out
   * (api#785): `sourceId` is a booking of any kind, an Event line or a
   * sponsorship. A paid invoice for the lines (event checkout, sponsorship)
   * says it itself. Otherwise it is the currency of the country where it
   * happens, the one a booking payment must be made in (api#559). A booking's
   * own invoice is not asked: it carries what the app sent when booking.
   */
  static async chargedCurrency(
    sourceId: string,
    db: AppTransactionClient = prisma,
  ): Promise<string> {
    const paidInvoice = {
      status: {
        in: [
          InvoiceStatus.paid,
          InvoiceStatus.partially_refunded,
          InvoiceStatus.refunded,
        ],
      },
    };
    const select = { invoice: { select: { currency: true } } };
    const billed = await db.invoiceItem.findFirst({
      where: {
        sourceId,
        sourceType: { not: InvoiceSourceType.booking },
        invoice: paidInvoice,
      },
      select,
    });
    if (billed) return billed.invoice.currency.toUpperCase();

    const where = { where: { id: sourceId }, select: { bookingId: true } };
    const lines = await Promise.all([
      db.eventVenueTransaction.findUnique(where),
      db.eventAssetTransaction.findUnique(where),
      db.eventServiceTransaction.findUnique(where),
    ]);
    const bookingId = lines.find((l) => l?.bookingId)?.bookingId ?? sourceId;

    const invoiceIds = await PayableRepo.invoiceIdsForBooking(bookingId, db);
    if (invoiceIds.length) {
      const lineInvoice = await db.invoiceItem.findFirst({
        where: {
          invoiceId: { in: invoiceIds },
          sourceType: { not: InvoiceSourceType.booking },
          invoice: paidInvoice,
        },
        select,
      });
      if (lineInvoice) return lineInvoice.invoice.currency.toUpperCase();
    }

    const payable = await PayableRepo.find(bookingId, db);
    return payable ? currencyForCountry(payable.country) : DEFAULT_CURRENCY;
  }

  /**
   * The attempts to pay an event booking that may still be under way, from
   * both ways of paying: the PaymentIntent last made for it
   * (`openPaymentIntentId`) and any event-checkout session still active. The
   * caller asks Stripe what state each is in.
   */
  static async openAttempts(
    bookingId: string,
    tx: AppTransactionClient = prisma,
  ): Promise<{ intentId: string | null; sessionIds: string[] }> {
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      select: { openPaymentIntentId: true },
    });
    const invoiceIds = await PayableRepo.invoiceIdsForBooking(bookingId, tx);
    return {
      intentId: booking?.openPaymentIntentId ?? null,
      sessionIds: await PayableRepo.openSessions(invoiceIds, tx),
    };
  }

  /** The Stripe Checkout sessions of these invoices that may still be paid. */
  static async openSessions(
    invoiceIds: string[],
    tx: AppTransactionClient = prisma,
  ): Promise<string[]> {
    if (invoiceIds.length === 0) return [];
    const checkouts = await tx.checkout.findMany({
      where: {
        invoiceId: { in: invoiceIds },
        status: "active",
        providerSessionId: { not: null },
      },
      select: { providerSessionId: true },
    });
    return checkouts.map((c) => c.providerSessionId!);
  }

  /** Remembers the PaymentIntent just made to pay an event booking. */
  static async setOpenPaymentIntent(
    bookingId: string,
    intentId: string,
    tx: AppTransactionClient = prisma,
  ): Promise<void> {
    await tx.booking.update({
      where: { id: bookingId },
      data: { openPaymentIntentId: intentId },
    });
  }

  /** A checkout whose Stripe session has expired, or was just expired. */
  static async closeCheckoutSession(
    sessionId: string,
    tx: AppTransactionClient = prisma,
  ): Promise<void> {
    await tx.checkout.updateMany({
      where: { providerSessionId: sessionId, status: "active" },
      data: { status: "expired" },
    });
  }

  /** Whether a provider payment is already recorded as paid. */
  static async isPaidReference(
    providerReference: string,
    tx: AppTransactionClient = prisma,
  ): Promise<boolean> {
    const payment = await tx.payment.findUnique({
      where: { providerReference },
      select: { status: true },
    });
    return payment?.status === PaymentStatus.paid;
  }

  /**
   * Serializes every start of a payment for one booking, from either way of
   * paying, until the caller's transaction ends: the booking row lock the
   * event checkout already takes, so both ways of paying take the same lock
   * and in the same order (no deadlock). Writes to `openPaymentIntentId` wait
   * on it too.
   */
  static async lockForPayment(
    bookingId: string,
    tx: AppTransactionClient,
  ): Promise<void> {
    await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
  }

  /**
   * Forgets a finished PaymentIntent: paid, or cancelled or expired as Stripe
   * itself reports. Only that intent, so a newer one is never cleared.
   */
  static async clearOpenPaymentIntent(
    bookingId: string,
    intentId: string,
    tx: AppTransactionClient = prisma,
  ): Promise<void> {
    await tx.booking.updateMany({
      where: { id: bookingId, openPaymentIntentId: intentId },
      data: { openPaymentIntentId: null },
    });
  }
}

function isItemOpen(b: {
  status: ItemBookingStatus;
  paymentStatus: PaymentStatus;
}): boolean {
  return (
    b.status === ItemBookingStatus.pending &&
    b.paymentStatus !== PaymentStatus.paid
  );
}
