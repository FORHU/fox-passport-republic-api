import { AppError, notFound } from "../../utils/errors";
import {
  agreedPolicy,
  stampAgreedPolicies,
} from "../cancellation-policy/agreed-policy";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import InvoiceSvc from "./invoice.service";
import {
  eventBreakdownLines,
  type EventCharges,
} from "./event-breakdown-snapshot";
import {
  appliedSwaps,
  invoicedLine,
  paidBesideInvoice,
  replacedLines,
  spreadRefund,
  withReplacements,
} from "./replaced-lines";
import {
  commissionPctOf,
  lineSnapshot,
  percentOf,
  shareOf,
} from "../pricing/event-breakdown";
import CheckoutSvc from "./checkout.service";
import PricingSvc from "../pricing/pricing.service";
import RefundSvc from "../refund/refund.service";
import PromotionSvc from "../promotion/promotion.service";
import PaymentRepo from "./payment.repository";
import PayoutSvc from "../payout/payout.service";
import PayoutDeductionRepo, {
  type DeductionOrder,
} from "../payout/payout-deduction.repository";
import { queueRefund, sendRefunds } from "../refund/refund-outbox";
import NotificationService from "../notifications/user-notification.service";
import AvailabilitySvc from "../availability/availability.service";
import { toStripeCents, formatCurrency } from "../../utils/pricing";
import { currencyForCountry, DEFAULT_CURRENCY } from "../../utils/currency";
import {
  BookingStatus,
  InvoiceSourceType,
  InvoiceStatus,
  PaymentStatus,
  PayoutSourceType,
  Prisma,
  RefundStatus,
  type Refund,
  TransactionStatus,
} from "@prisma/client";
import PayableRepo from "./payable.repository";
import { bookingCache } from "../../utils/cache-namespaces";
import {
  announceToAdmins,
  announceToUser,
} from "../../infrastructure/socket/invalidate";
import PaymentAttemptSvc, { alreadyPaid } from "./payment-attempt.service";

/**
 * Partly paid, or billed differently from the booking's total: this panel
 * bills whole lines, so the rest is paid the normal way, which charges
 * exactly what's left (api#562).
 */
const payRemainingFromBooking = () =>
  new AppError(
    "Pay the rest of this booking from the booking itself.",
    409,
    "PAY_REMAINING_FROM_BOOKING",
  );

const REUSABLE_STATUSES = ["pending", "processing"] as const;
// Both are payable: `pending` is a pre-attached item, which never required
// confirmation (Design A); `approved` is an ad-hoc marketplace item the
// provider has confirmed. `pending_provider_confirmation` blocks checkout
// entirely (see BlockingItemsError below) rather than being silently
// excluded — a citizen who selected an item should see why it isn't being
// charged, not have it quietly vanish from the invoice.
const PAYABLE_STATUSES = ["pending", "approved"] as const;

export class BlockingItemsError extends AppError {
  constructor(public readonly blockingItemIds: string[]) {
    super(
      `Checkout is blocked: ${blockingItemIds.length} item(s) are still awaiting provider confirmation`,
      409,
      "ITEMS_AWAITING_CONFIRMATION",
    );
  }
}

/** A payable transaction row with its stored pricing snapshot (#264 T1). */
type SnapshotRow = {
  id: string;
  agreedPrice: Prisma.Decimal;
  commissionPct: Prisma.Decimal | null;
  commissionAmount: Prisma.Decimal | null;
  platformFeePct: Prisma.Decimal | null;
  platformFeeAmount: Prisma.Decimal | null;
  processingFeeAmount: Prisma.Decimal | null;
  category: string | null;
  venue?: { category: string } | null;
  asset?: { category: string } | null;
  service?: { category: string } | null;
};

function hasSnapshot(row: SnapshotRow): boolean {
  return (
    row.commissionPct != null &&
    row.commissionAmount != null &&
    row.platformFeePct != null &&
    row.platformFeeAmount != null &&
    row.processingFeeAmount != null
  );
}

/** The listing's category, which picks the line's FoxPassport fee rule. */
function listingCategory(row: SnapshotRow): string | null {
  return (
    row.category ??
    row.venue?.category ??
    row.asset?.category ??
    row.service?.category ??
    null
  );
}

/** Refunds that count against a line: issued, or on their way. */
const COUNTED_REFUND_STATUSES: RefundStatus[] = [
  RefundStatus.pending,
  RefundStatus.succeeded,
];

/** The Payout source type for each kind of Event line. */
const PAYOUT_SOURCE_TYPE = {
  [InvoiceSourceType.event_venue_transaction]:
    PayoutSourceType.event_venue_transaction,
  [InvoiceSourceType.event_asset_transaction]:
    PayoutSourceType.event_asset_transaction,
  [InvoiceSourceType.event_service_transaction]:
    PayoutSourceType.event_service_transaction,
} as const;

/**
 * Vouchers aren't offered on Pay Now. On Events priced with the per-line
 * breakdown (#264 Q7, D11) a discount would have to say which of the
 * commission, fee and Foxer price it comes out of. On older Events it would
 * bill less than the booking owes, so the booking could never be settled
 * (api#562). A voucher is applied when booking, in the booking's total.
 */
function vouchersNotOffered() {
  return new AppError(
    "Vouchers can't be used on events yet. Remove the code to continue.",
    400,
    "VOUCHERS_NOT_OFFERED_ON_EVENTS",
  );
}

export default class EventCheckoutSvc {
  /**
   * The event and its payable (accepted, unpaid) transactions — shared by
   * `createEventCheckout` and `getPaymentSummary` so "what counts as
   * payable" exists in exactly one place rather than drifting between the
   * endpoint that charges and the one that only previews the charge.
   *
   * `tx`: optional, so `createEventCheckout` can read this under its own
   * transaction/lock rather than a separate, potentially stale read.
   */
  private static async getPayableItems(
    eventId: string,
    tx: AppTransactionClient = prisma,
  ) {
    const event = await tx.event.findUnique({
      where: { id: eventId },
      include: {
        bookings: {
          select: { id: true, supplierWithdrawalPriceReview: true },
          take: 1,
        },
        // `included: true`: an item the client left out of the package
        // (`included: false`) is never charged (#264 review).
        // A venue is payable like any other line: `pending`, or `approved`
        // (a matched venue, and one whose Mayor confirmed it). Only
        // `pending` was charged before, so an approved venue was left off.
        venueTransactions: {
          where: { status: { in: [...PAYABLE_STATUSES] }, included: true },
          include: {
            venue: { select: { name: true, category: true } },
            provider: { select: { name: true } },
          },
        },
        assetTransactions: {
          where: { status: { in: [...PAYABLE_STATUSES] }, included: true },
          include: {
            asset: { select: { name: true, category: true } },
            provider: { select: { name: true } },
          },
        },
        serviceTransactions: {
          where: { status: { in: [...PAYABLE_STATUSES] }, included: true },
          include: {
            service: { select: { name: true, category: true } },
            provider: { select: { name: true } },
          },
        },
      },
    });

    if (!event) throw notFound("Event");

    // Anything still awaiting provider confirmation blocks checkout
    // entirely, cleanly, rather than being silently dropped from the
    // invoice — a citizen who picked an item should see why it isn't
    // charged, not have it quietly disappear.
    const [blockingAssets, blockingServices, blockingVenues] =
      await Promise.all([
        tx.eventAssetTransaction.findMany({
          where: {
            eventId,
            status: "pending_provider_confirmation",
            included: true,
          },
          select: { id: true },
        }),
        tx.eventServiceTransaction.findMany({
          where: {
            eventId,
            status: "pending_provider_confirmation",
            included: true,
          },
          select: { id: true },
        }),
        tx.eventVenueTransaction.findMany({
          where: {
            eventId,
            status: "pending_provider_confirmation",
            included: true,
          },
          select: { id: true },
        }),
      ]);
    const blockingIds = [
      ...blockingAssets.map((a) => a.id),
      ...blockingServices.map((s) => s.id),
      ...blockingVenues.map((v) => v.id),
    ];
    if (blockingIds.length > 0) {
      throw new BlockingItemsError(blockingIds);
    }

    const items: Parameters<typeof InvoiceSvc.createInvoice>[0]["items"] = [];
    // Each item's own scope — feeds `PricingSvc.resolveEventLineItemDiscounts`
    // so a Foxer-owned voucher can match the exact listing it was scoped to,
    // the same way it would on a direct asset/service/venue booking.
    const pricingItems: Parameters<
      typeof PricingSvc.resolveEventLineItemDiscounts
    >[0] = [];
    // Citizen-facing breakdown for the payment panel — which venue/gear/
    // talent this payment actually covers, unlike `items` above whose
    // `description` is just an internal transaction id.
    const displayItems: Array<{
      type: "venue" | "asset" | "service";
      name: string;
      providerName: string;
      amount: number;
    }> = [];

    const toNumber = (amount: Prisma.Decimal | number) =>
      amount instanceof Prisma.Decimal ? amount.toNumber() : amount;

    event.venueTransactions.forEach((t) => {
      items.push({
        amount: t.agreedPrice,
        description: `Venue Reservation: ${t.id}`,
        sourceType: InvoiceSourceType.event_venue_transaction,
        sourceId: t.id,
      });
      pricingItems.push({
        sourceId: t.id,
        amount: toNumber(t.agreedPrice),
        transactionType: "venue",
        category: t.venue.category,
        venueId: t.venueId,
      });
      displayItems.push({
        type: "venue",
        name: t.venue.name,
        providerName: t.provider.name,
        amount: toNumber(t.agreedPrice),
      });
    });

    event.assetTransactions.forEach((t) => {
      items.push({
        amount: t.agreedPrice,
        description: `Gear Rental: ${t.id}`,
        sourceType: InvoiceSourceType.event_asset_transaction,
        sourceId: t.id,
      });
      pricingItems.push({
        sourceId: t.id,
        amount: toNumber(t.agreedPrice),
        transactionType: "asset",
        category: t.asset.category,
        assetId: t.assetId,
      });
      displayItems.push({
        type: "asset",
        name: t.asset.name,
        providerName: t.provider.name,
        amount: toNumber(t.agreedPrice),
      });
    });

    event.serviceTransactions.forEach((t) => {
      items.push({
        amount: t.agreedPrice,
        description: `Talent Service: ${t.id}`,
        sourceType: InvoiceSourceType.event_service_transaction,
        sourceId: t.id,
      });
      pricingItems.push({
        sourceId: t.id,
        amount: toNumber(t.agreedPrice),
        transactionType: "service",
        category: t.service.category,
        serviceId: t.serviceId,
      });
      displayItems.push({
        type: "service",
        name: t.service.name,
        providerName: t.provider.name,
        amount: toNumber(t.agreedPrice),
      });
    });

    const charges = await this.eventCharges(event);

    return { event, items, pricingItems, displayItems, charges };
  }

  /**
   * What an Event priced with the per-line breakdown charges (#264 T12.1):
   * each payable line's stored snapshot (Foxer price, commission, FoxPassport
   * fee, processing fee). A line without one (an item added to the booking
   * before snapshots were written) is priced now with the Event's own rate.
   * Null for an Event priced before per-Event rates existed, which keeps the
   * old checkout pricing unchanged.
   */
  private static async eventCharges(event: {
    commissionPct: Prisma.Decimal | null;
    venueTransactions: SnapshotRow[];
    assetTransactions: SnapshotRow[];
    serviceTransactions: SnapshotRow[];
  }): Promise<
    | (EventCharges & {
        /** Lines priced just now, whose snapshot checkout stores on the row. */
        newSnapshots: {
          kind: "venue" | "asset" | "service";
          id: string;
          snapshot: ReturnType<typeof lineSnapshot>;
        }[];
      })
    | null
  > {
    if (event.commissionPct == null) return null;
    const commissionPct = commissionPctOf(event.commissionPct);

    // Same order as `items` in `getPayableItems`: venues, gear, services.
    const rows: { row: SnapshotRow; kind: "venue" | "asset" | "service" }[] = [
      ...event.venueTransactions.map((row) => ({
        row,
        kind: "venue" as const,
      })),
      ...event.assetTransactions.map((row) => ({
        row,
        kind: "asset" as const,
      })),
      ...event.serviceTransactions.map((row) => ({
        row,
        kind: "service" as const,
      })),
    ];

    const unpriced = rows.filter(({ row }) => !hasSnapshot(row));
    const priced = unpriced.length
      ? await PricingSvc.calculateEventBreakdownForLines(
          unpriced.map(({ row, kind }) => ({
            kind,
            listingId: row.id,
            category: listingCategory(row),
            // `agreedPrice` is already the whole line (price × quantity).
            unitPrice: row.agreedPrice,
          })),
          commissionPct,
        )
      : null;
    const pricedById = new Map(
      unpriced.map(({ row }, i) => [row.id, priced!.lines[i]] as const),
    );
    const newSnapshots = unpriced.map(({ row, kind }, i) => ({
      kind,
      id: row.id,
      snapshot: lineSnapshot(priced!.lines[i]),
    }));

    let itemsTotal = new Prisma.Decimal(0);
    let commissionTotal = new Prisma.Decimal(0);
    let platformFee = new Prisma.Decimal(0);
    let processingFee = new Prisma.Decimal(0);
    const lines = rows.map(({ row }) => {
      const now = pricedById.get(row.id);
      const line = now
        ? {
            price: now.price,
            commissionPct: now.commissionPct,
            commission: now.commission,
            platformFeePct: now.platformFeePct,
            platformFee: now.platformFee,
            processingFee: now.processingFee,
          }
        : {
            price: row.agreedPrice.toNumber(),
            commissionPct: row.commissionPct!.toNumber(),
            commission: row.commissionAmount!.toNumber(),
            platformFeePct: row.platformFeePct!.toNumber(),
            platformFee: row.platformFeeAmount!.toNumber(),
            processingFee: row.processingFeeAmount!.toNumber(),
          };
      const lineTotal = new Prisma.Decimal(line.price)
        .plus(line.commission)
        .plus(line.platformFee)
        .plus(line.processingFee);
      itemsTotal = itemsTotal.plus(line.price);
      commissionTotal = commissionTotal.plus(line.commission);
      platformFee = platformFee.plus(line.platformFee);
      processingFee = processingFee.plus(line.processingFee);
      return { sourceId: row.id, ...line, lineTotal: lineTotal.toNumber() };
    });

    return {
      itemsTotal: itemsTotal.toNumber(),
      commissionTotal: commissionTotal.toNumber(),
      platformFee: platformFee.toNumber(),
      processingFee: processingFee.toNumber(),
      total: itemsTotal
        .plus(commissionTotal)
        .plus(platformFee)
        .plus(processingFee)
        .toNumber(),
      lines,
      newSnapshots,
    };
  }

  /**
   * Stores the snapshot of each line checkout priced just now, inside the
   * checkout transaction (#264 T13): payouts and refunds then read the same
   * commission and fees the client was charged.
   */
  private static async storeNewSnapshots(
    tx: AppTransactionClient,
    newSnapshots: NonNullable<
      Awaited<ReturnType<typeof EventCheckoutSvc.eventCharges>>
    >["newSnapshots"],
  ) {
    for (const { kind, id, snapshot } of newSnapshots) {
      const data = { ...snapshot };
      if (kind === "venue") {
        await tx.eventVenueTransaction.update({ where: { id }, data });
      } else if (kind === "asset") {
        await tx.eventAssetTransaction.update({ where: { id }, data });
      } else {
        await tx.eventServiceTransaction.update({ where: { id }, data });
      }
    }
  }

  /**
   * Generates a consolidated invoice and checkout session for an Event.
   * Finds all accepted transactions (Venue, Gear, Talent) for this event.
   *
   * Retry-safe: a double-click, a lost response, or a frontend retry hitting
   * this twice in a row must not throw `InvoiceSvc.createInvoice`'s
   * double-invoicing guard — it reuses whatever invoice is already open for
   * this event's items instead of trying to create a second one.
   *
   * `voucherCodes` may mix any number of Foxer-owned codes (each matched to
   * its own line item — see `PricingSvc.resolveEventLineItemDiscounts`) with
   * at most one platform-wide code. There's no "one code per checkout"
   * limit here: a citizen can redeem every voucher they're eligible for
   * across this event's different providers in one go, same as any
   * multi-seller marketplace cart.
   */
  /**
   * The full checkout-initiation sequence, all inside one transaction:
   * advisory lock -> lock booking -> verify ownership/status/expiry ->
   * lock+revalidate availability -> validate item statuses (via
   * getPayableItems' blocking-item check) -> recompute prices/total
   * (PricingSvc, inside InvoiceSvc.createInvoice) -> prevent duplicate
   * checkout (findInvoiceForSource, still inside the lock) -> create
   * Invoice + pending Checkout -> commit. The real Stripe call happens
   * strictly AFTER this transaction returns — never inside it — so a
   * network failure or crash talking to Stripe cannot leave a committed
   * Invoice with an inconsistent Checkout, and holding a DB transaction
   * open across a network round-trip is avoided entirely.
   */
  static async createEventCheckout(
    eventId: string,
    payerId: string,
    voucherCodes: string[] = [],
  ) {
    // Two concurrent requests for the same event (not just a slow retry
    // after the first has already committed) would otherwise both pass
    // `findInvoiceForSource`'s check before either's `createInvoice` call
    // commits, producing two Invoices for the same items — the guard in
    // `InvoiceSvc.createInvoice` runs inside its own transaction and can't
    // see another in-flight one. `pg_advisory_xact_lock` serializes callers
    // on this event: the second caller blocks here until the first's whole
    // find-or-create flow below has committed, and then correctly finds
    // (and reuses) what the first one just created.
    const { checkout, invoice } = await prisma.$transaction(
      async (tx) => {
        // Serializes every concurrent caller for this event — the second
        // caller's advisory-lock acquisition blocks until the first's
        // entire flow below (now genuinely inside this same transaction,
        // not a separately-committing nested one) has committed or rolled
        // back.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`event-checkout:${eventId}`}, 0))`;

        const { event, items, pricingItems, charges } =
          await this.getPayableItems(eventId, tx);
        if (voucherCodes.length > 0) {
          throw vouchersNotOffered();
        }

        if (event.clientId !== payerId) {
          throw new AppError(
            "Unauthorized: only this event's client may pay for it",
            403,
          );
        }
        // The same rule every other booking path enforces (BookingSvc,
        // AssetBookingSvc, ServiceBookingSvc) — paying for an event is booking it.
        const payer = await tx.user.findUnique({
          where: { id: payerId },
          select: { isEmailVerified: true },
        });
        if (payer?.isEmailVerified !== true) {
          throw new AppError(
            "Please verify your email address before booking",
            403,
          );
        }
        if (items.length === 0) {
          throw new AppError(
            "No payable transactions found for this event.",
            400,
          );
        }

        if (event.bookings[0]) {
          await this.assertPaidInPesos(event.bookings[0].id);
        }

        // Lock the booking row itself — belt-and-suspenders alongside the
        // advisory lock above, and the mechanism that actually matches the
        // approved design's "lock booking" step in the checkout sequence.
        const booking = event.bookings[0];
        if (!booking) {
          throw new AppError(
            "This event has no booking to check out — nothing to charge.",
            400,
          );
        }
        await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${booking.id} FOR UPDATE`;

        // One outstanding balance, whichever way it is paid (api#562): the
        // same lock as the normal booking payment, and the same ledger.
        await PayableRepo.lockForPayment(booking.id, tx);
        // api#710: the policies shown now are what the customer pays under.
        await stampAgreedPolicies(booking.id, tx);
        const bookingRow = await tx.booking.findUniqueOrThrow({
          where: { id: booking.id },
          select: {
            status: true,
            totalAmount: true,
            supplierWithdrawalPriceReview: true,
          },
        });
        if (bookingRow.supplierWithdrawalPriceReview != null) {
          throw new AppError(
            "Review the updated package price before paying for this booking.",
            409,
            "PRICE_REVIEW_REQUIRED",
          );
        }
        // Paid, cancelled or completed: the same answer the normal payment gives.
        if (bookingRow.status !== BookingStatus.pending) {
          throw new AppError(
            "This booking can't be paid now.",
            409,
            "NOT_PAYABLE",
          );
        }
        const paid = await PayableRepo.paidForBooking(
          booking.id,
          undefined,
          tx,
        );
        const total = bookingRow.totalAmount.toNumber();
        if (toStripeCents(total - paid) <= 0) throw alreadyPaid();
        // This panel bills whole lines (payouts are allocated per line), so
        // it can't take just the rest: the normal booking payment can.
        if (toStripeCents(paid) > 0) throw payRemainingFromBooking();
        /**
         * Last, once every other check has passed, so a refused Pay Now never
         * cancels anything at Stripe (a cancel can't be rolled back): the
         * invoice must bill exactly what the booking owes, then any other
         * attempt still under way is checked at Stripe.
         *
         * The invoice's total can differ
         * on an older Event: its booking priced the fee as a venue booking,
         * this panel prices it as an event, and a fee rule or promotion for
         * one but not the other changes the figure. The booker pays from the
         * booking instead, which charges its own total; a person is told, so
         * an inconsistent fee rule doesn't go unnoticed.
         */
        const readyToCharge = async (invoice: {
          id: string;
          grossAmount: Prisma.Decimal;
        }) => {
          const billed = invoice.grossAmount.toNumber();
          if (toStripeCents(billed) !== toStripeCents(total)) {
            console.error(
              "[PAYMENT-ATTENTION] Pay Now bills a different total than the booking",
              JSON.stringify({
                bookingId: booking.id,
                eventId,
                invoiceId: invoice.id,
                billed,
                bookingTotal: total,
                perLinePricing: charges != null,
              }),
            );
            throw payRemainingFromBooking();
          }
          await PaymentAttemptSvc.resolveOpenAttempts(booking.id, tx);
        };

        // Re-validate availability for every payable item under the same
        // lock used everywhere else — closes the exact race the approved
        // design named: confirmation or availability changing between
        // checkout-open and payment-submit must be caught here, not
        // trusted from when the screen was opened.
        const availabilityItems = [
          ...event.assetTransactions.map((t) => ({
            kind: "asset" as const,
            itemId: t.assetId,
            dateRange: { start: event.startAt, end: event.endAt },
            quantity: t.quantity,
          })),
          ...event.serviceTransactions.map((t) => ({
            kind: "service" as const,
            itemId: t.serviceId,
            dateRange: { start: event.startAt, end: event.endAt },
            eventId: event.id,
          })),
        ];
        if (availabilityItems.length > 0) {
          await AvailabilitySvc.validateForCheckout(
            tx,
            booking.id,
            availabilityItems,
          );
        }

        // Every item here was added together from the same query, so finding
        // an invoice for any one of them means it covers all of them.
        const existing = await InvoiceSvc.findInvoiceForSource(
          items[0].sourceType,
          items[0].sourceId,
        );
        if (existing) {
          if (existing.status === "paid") {
            throw new AppError("This event has already been paid for.", 409);
          }
          if (
            (REUSABLE_STATUSES as readonly string[]).includes(existing.status)
          ) {
            await readyToCharge(existing);
            const reusedCheckout = await CheckoutSvc.createPendingCheckout(
              tx,
              existing.id,
            );
            return { checkout: reusedCheckout, invoice: existing };
          }
          // cancelled/failed/refunded — not blocking, falls through to a fresh invoice below.
        }

        // An Event with the per-line breakdown: charge its lines' totals.
        if (charges) {
          await this.storeNewSnapshots(tx, charges.newSnapshots);
          const newInvoice = await InvoiceSvc.createInvoice(
            {
              payerId,
              pricingContext: { transactionType: "event" },
              items,
              eventCharges: charges,
              dueDate: event.startAt,
            },
            tx,
          );
          await readyToCharge(newInvoice);
          const newCheckout = await CheckoutSvc.createPendingCheckout(
            tx,
            newInvoice.id,
          );
          return { checkout: newCheckout, invoice: newInvoice };
        }

        // Resolve every voucher code up front — a bad code (invalid,
        // matches nothing in this cart, two codes aimed at one item) must
        // fail the whole checkout attempt rather than silently create an
        // undiscounted invoice.
        const { itemDiscounts, blanketCode } =
          await PricingSvc.resolveEventLineItemDiscounts(
            pricingItems,
            voucherCodes,
            payerId,
          );

        // Build Pricing Context — only the blanket (platform-wide) code, if
        // any, flows through here; per-item discounts were already resolved
        // above and are passed to InvoiceSvc directly.
        const pricingContext = {
          transactionType: "event",
          // `Event` has no `type` field — `eventCategory` is the enum that
          // carries this (corporate/birthday/wedding/social/other), and it's
          // required, so there's nothing to fall back from.
          category: event.eventCategory,
          voucherCode: blanketCode,
        };

        // Create Invoice — prices/total recomputed here from the
        // `agreedPrice` values just re-read under lock, never from
        // anything client-supplied.
        const newInvoice = await InvoiceSvc.createInvoice(
          {
            payerId,
            pricingContext,
            items,
            itemDiscounts,
            dueDate: event.startAt, // Payment due by event start
          },
          tx,
        );
        await readyToCharge(newInvoice);

        // DB-only half of checkout creation — no Stripe call yet.
        const newCheckout = await CheckoutSvc.createPendingCheckout(
          tx,
          newInvoice.id,
        );

        return { checkout: newCheckout, invoice: newInvoice };
      },
      { timeout: 15000 }, // generous — may wait behind another caller's full flow, not just its own work
    );

    // Only after the transaction above has committed: the real Stripe call.
    const session = await CheckoutSvc.initiateProviderSession(
      checkout.id,
      invoice.id,
      invoice.grossAmount.toNumber(),
      invoice.currency,
    );

    return { ...session, invoice };
  }

  /**
   * This checkout charges every line's number in pesos, so it refuses a
   * booking that happens, or has a listing priced, in another currency
   * (api#785), as the booking payment refuses a mismatch.
   */
  private static async assertPaidInPesos(bookingId: string) {
    const payable = await PayableRepo.find(bookingId);
    if (!payable) return;
    const currencies = [
      currencyForCountry(payable.country),
      ...payable.listingCurrencies.map((c) => c.toUpperCase()),
    ];
    if (currencies.some((c) => c !== DEFAULT_CURRENCY)) {
      throw new AppError(
        "This booking isn't priced in pesos, so it can't be paid here.",
        409,
        "CURRENCY_MISMATCH",
      );
    }
  }

  /**
   * Read-only pricing preview for the event payment panel — subtotal,
   * discount, fee and total *before* the citizen commits to Pay Now.
   * Deliberately does not create an Invoice: doing that just to preview a
   * price would trip the double-invoicing guard on the real attempt that
   * follows.
   */
  static async getPaymentSummary(
    eventId: string,
    callerId: string,
    voucherCodes: string[] = [],
  ) {
    const { event, items, pricingItems, displayItems, charges } =
      await this.getPayableItems(eventId);

    if (event.clientId !== callerId) {
      throw new AppError(
        "Unauthorized: only this event's client may view its payment summary",
        403,
      );
    }
    if (event.bookings[0]?.supplierWithdrawalPriceReview != null) {
      throw new AppError(
        "Review the updated package price before paying for this booking.",
        409,
        "PRICE_REVIEW_REQUIRED",
      );
    }
    if (items.length === 0) {
      throw new AppError("No payable transactions found for this event.", 400);
    }
    if (event.bookings[0]) await this.assertPaidInPesos(event.bookings[0].id);

    // Refused by `createEventCheckout` too, so the preview never shows a
    // discount Pay Now won't charge.
    if (voucherCodes.length > 0) throw vouchersNotOffered();

    // An Event with the per-line breakdown (#264 T12.1): every line and the
    // total, exactly as `createEventCheckout` will charge them.
    if (charges) {
      return {
        eventId,
        currency: "PHP",
        items: displayItems.map((display, i) => ({
          ...display,
          ...charges.lines[i],
          discountAmount: 0,
        })),
        subtotalAmount: charges.itemsTotal,
        commissionAmount: charges.commissionTotal,
        discountAmount: 0,
        platformFeeAmount: charges.platformFee,
        processingFeeAmount: charges.processingFee,
        grossAmount: charges.total,
      };
    }

    const subtotal = items.reduce((sum, item) => {
      const amt =
        item.amount instanceof Prisma.Decimal
          ? item.amount.toNumber()
          : item.amount;
      return sum + amt;
    }, 0);

    // Same resolution `createEventCheckout` will run, so the preview always
    // matches what Pay Now actually charges.
    const { itemDiscounts, blanketCode } =
      await PricingSvc.resolveEventLineItemDiscounts(
        pricingItems,
        voucherCodes,
        callerId,
      );

    let itemDiscountsTotal = 0;
    for (const { discountAmount } of itemDiscounts.values()) {
      itemDiscountsTotal += discountAmount;
    }

    const itemsWithDiscount = displayItems.map((display, i) => ({
      ...display,
      discountAmount:
        itemDiscounts.get(pricingItems[i].sourceId)?.discountAmount ?? 0,
    }));

    const pricingContext = {
      transactionType: "event",
      category: event.eventCategory,
      voucherCode: blanketCode,
      userId: callerId,
    };
    const breakdown = await PricingSvc.calculatePrice(
      subtotal - itemDiscountsTotal,
      pricingContext,
    );

    return {
      eventId,
      currency: "PHP",
      items: itemsWithDiscount,
      subtotalAmount: subtotal,
      discountAmount: itemDiscountsTotal + (breakdown.discount?.amount ?? 0),
      platformFeeAmount: breakdown.platformFee?.amount ?? 0,
      grossAmount: breakdown.finalAmount,
    };
  }

  /**
   * Cancels a whole multi-provider Event booking and refunds it — the
   * Invoice-based counterpart to `BookingSvc.cancelWithRefunds` (which
   * covers the older, single-`Booking` model). There's no partial-item
   * cancellation here: the citizen cancels the whole Event in one action,
   * same as the Booking flow cancels the whole booking.
   *
   * Each line item gets its own refund percentage from *its own* provider's
   * cancellation policy (a Strict venue and a Flexible gear rental on the
   * same Event can refund differently), a separate Stripe refund against
   * the invoice's one shared PaymentIntent, and — if that item's payout
   * already transferred — a best-effort transfer reversal so the provider
   * doesn't keep money that was refunded to the citizen.
   */
  static async cancelEvent(eventId: string, requesterId: string) {
    const event = await prisma.event.findUnique({
      where: { id: eventId },
      include: {
        venueTransactions: {
          include: {
            venue: {
              include: { cancellationPolicy: { include: { rules: true } } },
            },
          },
        },
        assetTransactions: {
          include: {
            asset: {
              include: { cancellationPolicy: { include: { rules: true } } },
            },
          },
        },
        serviceTransactions: {
          include: {
            service: {
              include: { cancellationPolicy: { include: { rules: true } } },
            },
          },
        },
      },
    });
    if (!event) throw notFound("Event");
    if (event.clientId !== requesterId) {
      throw new AppError(
        "Unauthorized: only this event's client may cancel it",
        403,
      );
    }
    if (event.eventStatus === "cancelled") {
      throw new AppError("Event is already cancelled", 409);
    }
    if (event.startAt.getTime() <= Date.now()) {
      throw new AppError(
        "Event has already started — cancellation is no longer allowed",
        400,
      );
    }

    type CancellableTx = {
      id: string;
      status: TransactionStatus;
      providerId: string;
      sourceType: keyof typeof PAYOUT_SOURCE_TYPE;
      policy: {
        rules: { hoursBeforeEvent: number; refundPercent: number }[];
      } | null;
    };
    const everyTx: CancellableTx[] = [
      ...event.venueTransactions.map((tx) => ({
        id: tx.id,
        status: tx.status,
        providerId: tx.providerId,
        sourceType: InvoiceSourceType.event_venue_transaction,
        policy: agreedPolicy(
          tx.cancellationPolicySnapshot,
          tx.venue.cancellationPolicy,
        ),
      })),
      ...event.assetTransactions.map((tx) => ({
        id: tx.id,
        status: tx.status,
        providerId: tx.providerId,
        sourceType: InvoiceSourceType.event_asset_transaction,
        policy: agreedPolicy(
          tx.cancellationPolicySnapshot,
          tx.asset.cancellationPolicy,
        ),
      })),
      ...event.serviceTransactions.map((tx) => ({
        id: tx.id,
        status: tx.status,
        providerId: tx.providerId,
        sourceType: InvoiceSourceType.event_service_transaction,
        policy: agreedPolicy(
          tx.cancellationPolicySnapshot,
          tx.service.cancellationPolicy,
        ),
      })),
    ];
    // A replaced line is settled through the one that took its place (api#922),
    // also when its Supplier had declined it, which leaves it `rejected`.
    let swaps = await appliedSwaps(eventId);
    const statusOf = new Map(everyTx.map((tx) => [tx.id, tx.status] as const));
    const replacedIds = replacedLines(
      swaps,
      (id) => statusOf.has(id) && statusOf.get(id) !== "cancelled",
    );
    const allTx = everyTx.filter(
      (tx) => tx.status !== "cancelled" && !replacedIds.has(tx.id),
    );

    if (allTx.length === 0) {
      throw new AppError("Nothing to cancel for this event.", 400);
    }
    // The event's bookings are cancelled with it, in the same transaction
    // (api#704): a booking left `confirmed` kept a ticket the door admitted,
    // and a check-in then released the payout of a cancelled event. A
    // completed booking was paid out already and is left as it is.
    const LIVE_BOOKING_STATUSES: BookingStatus[] = [
      BookingStatus.pending,
      BookingStatus.confirmed,
      BookingStatus.active,
    ];
    const liveBookings = await prisma.booking.findMany({
      where: { eventId, status: { in: LIVE_BOOKING_STATUSES } },
      select: { id: true, userId: true },
    });
    const cancelLiveBookings = prisma.booking.updateMany({
      where: { eventId, status: { in: LIVE_BOOKING_STATUSES } },
      data: { status: BookingStatus.cancelled },
    });
    const afterBookingsCancelled = async () => {
      if (liveBookings.length === 0) return;
      await bookingCache.invalidateAll();
      for (const b of liveBookings) announceToUser(b.userId, "bookings");
      announceToUser(event.organizerId, "bookings");
      announceToAdmins("bookings");
    };

    let invoice = await InvoiceSvc.findInvoiceForSource(
      allTx[0].sourceType,
      allTx[0].id,
    );
    // A replacement is on no invoice itself: the line it replaced is.
    for (
      let swap = swaps.get(allTx[0].id);
      !invoice && swap;
      swap = swaps.get(swap.from)
    ) {
      invoice = await InvoiceSvc.findInvoiceForSource(
        allTx[0].sourceType,
        swap.from,
      );
    }

    // No invoice, or one that was never paid: nothing was charged, so
    // there's nothing to refund and nothing was ever redeemed (redemptions
    // are only recorded once payment succeeds — see WebhookSvc.
    // handlePaymentSuccess) — just cancel everything.
    if (!invoice || invoice.status !== "paid") {
      // A booking paid on its own invoice (a PaymentIntent: web and mobile
      // booking payment, an own-idea request) has nothing on the lines'
      // invoice. It is cancelled the way its owner's own cancellation does
      // it, refunds included; cancelling it here without them kept the
      // client's money (api#704).
      const paidDirectly: { id: string; userId: string }[] = [];
      for (const b of liveBookings) {
        // Partly refunded by an earlier change still holds the rest (api#922).
        const held = await PayableRepo.refundablePayments([b.id]);
        if (held.length > 0) paidDirectly.push(b);
      }
      if (paidDirectly.some((b) => b.userId !== requesterId)) {
        throw new AppError(
          "A booking on this event was paid by someone else: it has to be cancelled from that booking",
          409,
        );
      }
      const directRefunds: Refund[] = [];
      if (paidDirectly.length > 0) {
        // Loaded here, not at the top: BookingSvc reaches this module
        // through its own imports.
        const { default: BookingSvc } =
          await import("../booking/booking.service");
        for (const b of paidDirectly) {
          const out = await BookingSvc.cancelWithRefunds(b.id, requesterId);
          directRefunds.push(...out.refunds);
        }
      }
      const directTotal = directRefunds
        .filter((r) => COUNTED_REFUND_STATUSES.includes(r.status))
        .reduce((sum, r) => sum.add(r.amount), new Prisma.Decimal(0));

      if (invoice && invoice.status === "pending") {
        await InvoiceSvc.cancelInvoice(invoice.id);
      }
      await prisma.$transaction([
        // The bookings before their lines, and those as gear, services, venues,
        // as every cancellation (api#930).
        prisma.$executeRaw`SELECT id FROM bookings WHERE "eventId" = ${eventId} ORDER BY id FOR UPDATE`,
        ...event.assetTransactions.map((tx) =>
          prisma.eventAssetTransaction.update({
            where: { id: tx.id },
            data: { status: TransactionStatus.cancelled },
          }),
        ),
        ...event.serviceTransactions.map((tx) =>
          prisma.eventServiceTransaction.update({
            where: { id: tx.id },
            data: { status: TransactionStatus.cancelled },
          }),
        ),
        ...event.venueTransactions.map((tx) =>
          prisma.eventVenueTransaction.update({
            where: { id: tx.id },
            data: { status: TransactionStatus.cancelled },
          }),
        ),
        cancelLiveBookings,
        prisma.event.update({
          where: { id: eventId },
          data: { eventStatus: "cancelled" },
        }),
      ]);
      await afterBookingsCancelled();
      return {
        refunds: directRefunds,
        totalRefunded: directTotal.toNumber(),
      };
    }

    const fullInvoice = await prisma.invoice.findUnique({
      where: { id: invoice.id },
      include: {
        items: true,
        // Partly refunded still holds money: a cheaper replacement gives the
        // difference back from it (api#922).
        payments: {
          where: {
            status: {
              in: [
                PaymentStatus.paid,
                PaymentStatus.partially_refunded,
                // Given back in full by an admin: the difference paid for a
                // replacement may still hold money (api#924).
                PaymentStatus.refunded,
              ],
            },
          },
        },
      },
    });
    const payment =
      fullInvoice?.payments.find((p) => RefundSvc.isRefundable(p)) ??
      fullInvoice?.payments[0];
    if (!fullInvoice || !payment) {
      throw new AppError(
        "No successful payment found for this event's invoice.",
        400,
      );
    }

    // The cancellation wins before any money moves: a second request at the
    // same moment loses here and refunds nothing (api#786, as api#670 does for
    // a booking). Everything that can refuse the cancellation is above.
    // Its bookings go in the same step: a Supplier swap is applied under the
    // booking's row lock and only while it is live, so none lands after this,
    // and one that landed since the lines were read stops it (api#922).
    //
    // What each line gives back is worked out and recorded in that step too,
    // with the lines and payments locked: an admin's refund of the same line
    // or payment is either counted here or finds this one (api#930), and a
    // crash after it loses nothing. Stripe is only called afterwards.
    const { queued, takenOff, givenByPayment, differencePayments } =
      await prisma.$transaction(
        async (db) => {
          for (const b of [...liveBookings].sort((x, y) =>
            x.id < y.id ? -1 : 1,
          )) {
            await db.$executeRaw`SELECT id FROM bookings WHERE id = ${b.id} FOR UPDATE`;
          }
          const locked = await db.$queryRaw<{ id: string; status: string }[]>`
        SELECT id, status::text FROM event_asset_transactions WHERE "eventId" = ${eventId} ORDER BY id FOR UPDATE`;
          locked.push(
            ...(await db.$queryRaw<{ id: string; status: string }[]>`
        SELECT id, status::text FROM event_service_transactions WHERE "eventId" = ${eventId} ORDER BY id FOR UPDATE`),
          );
          locked.push(
            ...(await db.$queryRaw<{ id: string; status: string }[]>`
        SELECT id, status::text FROM event_venue_transactions WHERE "eventId" = ${eventId} ORDER BY id FOR UPDATE`),
          );
          // A booking cancelled on its own meanwhile has refunded its share
          // already, and a moved date has another refund percentage.
          const stillLive = await db.booking.count({
            where: {
              id: { in: liveBookings.map((b) => b.id) },
              status: { in: LIVE_BOOKING_STATUSES },
            },
          });
          const now = await db.event.findUniqueOrThrow({
            where: { id: eventId },
            select: { startAt: true, eventStatus: true },
          });
          if (now.eventStatus === "cancelled") {
            throw new AppError("Event is already cancelled", 409);
          }
          const changed =
            stillLive !== liveBookings.length ||
            now.startAt.getTime() !== event.startAt.getTime() ||
            locked.some((l) => statusOf.get(l.id) !== l.status);
          const applied = await db.eventEditProposal.count({
            where: {
              eventId,
              type: "swap",
              status: "accepted",
              replacesTransactionId: { not: null },
              appliedTransactionId: { not: null },
            },
          });
          if (changed || applied !== swaps.size) {
            throw new AppError(
              "This event just changed. Refresh and try again.",
              409,
            );
          }
          const claimed = await db.event.updateMany({
            where: { id: eventId, eventStatus: { not: "cancelled" } },
            data: { eventStatus: "cancelled" },
          });
          if (claimed.count === 0) {
            throw new AppError("Event is already cancelled", 409);
          }
          await db.booking.updateMany({
            where: { eventId, status: { in: LIVE_BOOKING_STATUSES } },
            data: { status: BookingStatus.cancelled },
          });

          const queued: Refund[] = [];
          const takenOff: DeductionOrder[] = [];
          const beside = await paidBesideInvoice(
            eventId,
            liveBookings.map((b) => b.id),
            payment.id,
            db,
          );
          const differencePayments = beside.payments;
          swaps = beside.swaps;

          // An invoice charged with the per-line breakdown records each line's
          // whole total (#264 T12.1); older invoices don't.
          const chargedLines = withReplacements(
            eventBreakdownLines(fullInvoice.platformFeeSnapshot),
            swaps,
            [
              ...event.venueTransactions,
              ...event.assetTransactions,
              ...event.serviceTransactions,
            ],
          );

          // Refunds already issued on these payments (an admin's itemized refund,
          // say), by line, so a line is never refunded past what was charged, and by
          // payment, so neither is a payment. A line's are found by the line: the
          // payment they came from may be empty by now, and so not listed here.
          await PaymentRepo.lockPayments(
            [payment, ...differencePayments].map((p) => p.id),
            db,
          );
          const earlier = await db.refund.findMany({
            where: {
              // One that failed is still owed and waits to be sent again (api#927).
              OR: [
                {
                  paymentId: {
                    in: [payment, ...differencePayments].map((p) => p.id),
                  },
                },
                { invoiceItemId: { in: fullInvoice.items.map((i) => i.id) } },
                {
                  assetTransactionId: {
                    in: event.assetTransactions.map((t) => t.id),
                  },
                },
                {
                  serviceTransactionId: {
                    in: event.serviceTransactions.map((t) => t.id),
                  },
                },
              ],
            },
            select: {
              paymentId: true,
              amount: true,
              status: true,
              invoiceItemId: true,
              assetTransactionId: true,
              serviceTransactionId: true,
            },
          });
          const txIdOfItem = new Map(
            fullInvoice.items.map((i) => [i.id, i.sourceId] as const),
          );
          const refundedByTx = new Map<string, Prisma.Decimal>();
          const refundedByPayment = new Map<string, Prisma.Decimal>();
          // Without the ones that failed: what the invoices say went back.
          const givenByPayment = new Map<string, Prisma.Decimal>();
          const add = (
            map: Map<string, Prisma.Decimal>,
            key: string,
            amount: Prisma.Decimal,
          ) =>
            map.set(key, (map.get(key) ?? new Prisma.Decimal(0)).add(amount));
          for (const r of earlier) {
            if (r.paymentId) {
              add(refundedByPayment, r.paymentId, r.amount);
              if (COUNTED_REFUND_STATUSES.includes(r.status)) {
                add(givenByPayment, r.paymentId, r.amount);
              }
            }
            const txId =
              (r.invoiceItemId && txIdOfItem.get(r.invoiceItemId)) ??
              r.assetTransactionId ??
              r.serviceTransactionId;
            if (txId) add(refundedByTx, txId, r.amount);
          }
          if (!RefundSvc.isRefundable(payment)) {
            refundedByPayment.set(payment.id, payment.amount);
            givenByPayment.set(payment.id, payment.amount);
          }

          for (const tx of allTx) {
            const origin = invoicedLine(tx.id, swaps, (id) =>
              fullInvoice.items.some((i) => i.sourceId === id),
            );
            const invoiceItem = fullInvoice.items.find(
              (i) => i.sourceId === origin?.id,
            );
            // Every line was invoiced, or took the place of one that was.
            if (!origin || !invoiceItem) continue;

            const { refundPercent, reason: policyReason } =
              RefundSvc.computeRefund(event.startAt, tx.policy);
            // The Foxer's policy % applies to the WHOLE line (#264 T14.1, owner
            // decision 2026-11-10): Foxer price + commission + FoxPassport fee +
            // processing fee, so a 100% policy returns everything the client paid
            // for the line. An older invoice refunds the item amount, as before.
            // Stripe keeps its own fee on a refund; FoxPassport absorbs it (Q3).
            const line = chargedLines.get(tx.id);
            const charged = line
              ? new Prisma.Decimal(line.lineTotal)
              : origin.delta.add(invoiceItem.amount);
            const left = Prisma.Decimal.max(
              0,
              [tx.id, ...origin.replaced].reduce(
                (sum, id) => sum.sub(refundedByTx.get(id) ?? 0),
                charged,
              ),
            );
            const refundAmount = Prisma.Decimal.min(
              percentOf(charged, refundPercent),
              left,
            );

            // A replacement comes off the payments of differences first, any other
            // line off the Event's own payment, never past what each still holds:
            // Stripe refuses the whole of a refund that is too large.
            const { parts, short: owed } = spreadRefund(
              refundAmount,
              origin.replaced.length > 0
                ? [...differencePayments, payment]
                : [payment, ...differencePayments],
              refundedByPayment,
            );
            if (owed.gt(0)) {
              console.error(
                `[PAYMENT-ATTENTION] Event ${eventId}: ${owed.toString()} of line ${tx.id}'s refund had no payment left to come from`,
              );
            }
            // Recorded even when nothing goes back (a 0% policy).
            if (parts.length === 0) {
              parts.push({ from: payment, amount: new Prisma.Decimal(0) });
            }

            // Sent by the refund queue: one with no answer stays pending and is sent
            // again with the same key (api#927).
            for (const { from, amount } of parts) {
              if (amount.lte(0)) {
                queued.push(
                  await db.refund.create({
                    data: {
                      paymentId: from.id,
                      invoiceItemId: invoiceItem.id,
                      amount,
                      status: RefundStatus.succeeded,
                      reason: policyReason,
                    },
                  }),
                );
                continue;
              }
              add(refundedByPayment, from.id, amount);
              queued.push(
                await queueRefund(db, {
                  target: {},
                  paymentId: from.id,
                  intent: from.providerReference!,
                  amount,
                  reason: policyReason,
                  line: { invoiceItemId: invoiceItem.id },
                  // One cancellation refunds a line once, even if it is retried
                  // (api#786).
                  sendKey:
                    from.id === payment.id
                      ? `event-cancel-${eventId}-${invoiceItem.id}`
                      : `event-cancel-${eventId}-${invoiceItem.id}-${from.id}`,
                }),
              );
            }

            // Only the Foxer's share of the refund is clawed back from their payout.
            const foxerRefund = line
              ? shareOf(refundAmount.sub(owed), line.price, line.lineTotal)
              : refundAmount.sub(owed);
            takenOff.push({
              key: `event-cancel:${eventId}:${tx.id}`,
              providerId: tx.providerId,
              sourceType: PAYOUT_SOURCE_TYPE[tx.sourceType],
              sourceId: tx.id,
              amount: foxerRefund,
            });
          }
          await PayoutDeductionRepo.record(takenOff, db);
          const cancelled = {
            where: { eventId },
            data: { status: TransactionStatus.cancelled },
          };
          await db.eventAssetTransaction.updateMany(cancelled);
          await db.eventServiceTransaction.updateMany(cancelled);
          await db.eventVenueTransaction.updateMany(cancelled);
          return { queued, takenOff, givenByPayment, differencePayments };
        },
        { timeout: 30_000 },
      );

    const refunds = await sendRefunds(queued);
    // Issued or pending: a wallet refund (GCash, Maya) often comes back
    // `pending`, and it's still money on its way back to the client.
    let totalRefunded = new Prisma.Decimal(0);
    for (const row of refunds) {
      if (row.status === RefundStatus.failed) continue;
      totalRefunded = totalRefunded.add(row.amount);
      givenByPayment.set(
        row.paymentId!,
        (givenByPayment.get(row.paymentId!) ?? new Prisma.Decimal(0)).add(
          row.amount,
        ),
      );
    }
    for (const { providerId, sourceType, sourceId } of takenOff) {
      await PayoutSvc.settleDeductions({
        providerId,
        sourceType,
        sourceId,
      }).catch((e) =>
        console.error(
          `Payout reversal failed for ${sourceId} (event ${eventId})`,
          e,
        ),
      );
    }
    const statusAfter = (
      given: Prisma.Decimal,
      whole: Prisma.Decimal,
    ): InvoiceStatus =>
      // Nothing went back (a 0% policy): still `paid`, not
      // `partially_refunded` (api#704).
      given.gte(whole)
        ? "refunded"
        : given.gt(0)
          ? "partially_refunded"
          : "paid";
    const givenBack = (id: string) =>
      givenByPayment.get(id) ?? new Prisma.Decimal(0);
    const differencesByInvoice = new Map<string, typeof differencePayments>();
    for (const p of differencePayments) {
      if (!p.invoiceId) continue;
      differencesByInvoice.set(p.invoiceId, [
        ...(differencesByInvoice.get(p.invoiceId) ?? []),
        p,
      ]);
    }

    await prisma.$transaction([
      prisma.invoice.update({
        where: { id: invoice.id },
        data: {
          status: statusAfter(givenBack(payment.id), fullInvoice.grossAmount),
        },
      }),
      ...[...differencesByInvoice].map(([id, paid]) =>
        prisma.invoice.updateMany({
          // Not one retired when the event checkout was paid instead of it.
          where: { id, status: { in: ["paid", "partially_refunded"] } },
          data: {
            status: statusAfter(
              paid.reduce(
                (sum, p) => sum.add(givenBack(p.id)),
                new Prisma.Decimal(0),
              ),
              paid.reduce((sum, p) => sum.add(p.amount), new Prisma.Decimal(0)),
            ),
          },
        }),
      ),
    ]);
    await afterBookingsCancelled();

    // Voucher slots only free up once the cancellation itself has committed
    // — releasing first and having the transaction above fail would let a
    // citizen re-redeem a limited code against a booking that, from their
    // perspective, never actually got cancelled.
    await PromotionSvc.releaseInvoiceRedemptions(invoice.id).catch((e) =>
      console.error(
        `Failed to release voucher redemptions for invoice ${invoice.id} (event ${eventId})`,
        e,
      ),
    );

    // Immediate ack — the per-refund succeeded/failed follow-up (email +
    // this same in-app channel) fires later from RefundSvc's webhook
    // handlers once Stripe confirms each one, same as every other
    // cancellation flow in this codebase.
    NotificationService.create({
      userId: requesterId,
      type: "event_cancelled",
      title: "Event cancelled",
      message:
        totalRefunded.toNumber() > 0
          ? `${event.name} was cancelled. ${formatCurrency(totalRefunded.toNumber())} is being refunded.`
          : `${event.name} was cancelled.`,
      metadata: { link: `/event/${eventId}` },
    }).catch((e) =>
      console.error("Failed to create event-cancellation notification", e),
    );

    return { refunds, totalRefunded: totalRefunded.toNumber() };
  }
}
