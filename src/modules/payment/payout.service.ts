import { prisma } from "../../utils/prisma";
import { PayoutSourceType } from "@prisma/client";
import PayoutSvc from "../payout/payout.service";
import { roundTo, toStripeAmount } from "../../utils/currency";

/**
 * See docs/adr/0002-stripe-connect-payouts.md's "Addendum: why there are two
 * payout-computing services" for why this exists alongside
 * `payout/payout.service.ts` rather than being merged into it.
 */
export default class PaymentPayoutSvc {
  /**
   * Distributes funds for a paid invoice to the respective providers.
   * Calculates the gateway fee and platform fee allocations, then fires the
   * actual Stripe transfer for each one (reusing `payout/payout.service.ts`'s
   * `fireTransfer` — the two payout services differ in how they *compute* a
   * payout, not in how they *pay it out*).
   */
  static async allocatePayouts(invoiceId: string) {
    let paymentReference: string | null = null;
    const payoutIds = await prisma.$transaction(async (tx) => {
      // A cancellation claims the invoice: it either finds these payouts, or
      // is seen here and none are made (api#929).
      await tx.$executeRaw`SELECT id FROM invoices WHERE id = ${invoiceId} FOR UPDATE`;
      const invoice = await tx.invoice.findUnique({
        where: { id: invoiceId },
        include: {
          items: true,
          payments: {
            where: { status: { in: ["paid", "partially_refunded"] } },
            // A second payment is given back: the first one funds the payout.
            orderBy: { createdAt: "asc" },
          },
        },
      });

      if (!invoice) throw new Error("Invoice not found");
      // Cancelled before it was paid out: there is nothing to pay.
      if (
        invoice.status === "refunded" ||
        invoice.status === "partially_refunded"
      ) {
        return [];
      }
      if (invoice.status !== "paid")
        throw new Error("Cannot allocate a non-paid invoice");

      // Fast-path guard — the per-item upsert below is the real idempotency
      // guarantee (matches payout/payout.service.ts's @@unique([sourceType,
      // sourceId, providerId])), this just avoids the query loop entirely on
      // a retried webhook once allocation has already happened once.
      const sourceIds = invoice.items.map((i) => i.sourceId);
      const existingPayouts = await tx.payout.count({
        where: { sourceId: { in: sourceIds } },
      });
      if (existingPayouts > 0) return [];

      // We assume one primary successful payment for this invoice for fee calculations
      const payment = invoice.payments[0];
      if (!payment)
        throw new Error("No successful payment found for paid invoice");
      // Funds each transfer from this charge (source_transaction), resolved
      // by fireTransfer after the transaction: no Stripe call holds it open.
      paymentReference = payment.providerReference;

      // In V1, we split the platform fee across the line items proportionally.
      // Business Rule: FoxPassport absorbs promotional discounts by default,
      // so we do not subtract the discount from the provider's payout.
      const subtotalNum = invoice.subtotalAmount.toNumber();
      const platformFeeNum = invoice.platformFeeAmount.toNumber();

      const ids: string[] = [];

      for (const item of invoice.items) {
        const itemAmount = item.amount.toNumber();
        if (itemAmount <= 0) continue;

        // Proportional logic
        const itemRatio = itemAmount / subtotalNum;
        // Rounded first, so the parts on record add up to the whole.
        const itemPlatformFee = roundTo(
          platformFeeNum * itemRatio,
          invoice.currency,
        );

        // Mock Gateway Fee for Stripe (e.g., 2.9% + $0.30/Php15)
        const gatewayFee = roundTo(
          itemAmount * 0.029 + 15 * itemRatio,
          invoice.currency,
        );

        // A Foxer-owned voucher scoped to this exact line item (see
        // PricingSvc.resolveEventLineItemDiscounts / InvoiceItem.
        // discountAmount) is always provider-funded by construction — only
        // an admin's platform-wide promotion can lack that scope, and a
        // platform-wide discount is never recorded per item, only against
        // the invoice as a whole (the "we do not subtract the discount"
        // rule above). So unlike that rule, an item's own discountAmount
        // always comes out of that item's own provider, never the platform.
        const itemDiscountAmount = item.discountAmount.toNumber();

        const payoutAmount = roundTo(
          itemAmount - itemDiscountAmount - itemPlatformFee - gatewayFee,
          invoice.currency,
        );

        // Venue/asset/service transactions are deliberately *not* paid out
        // here, even though this function knows their provider and amount —
        // they belong to a Booking, and `PayoutSvc.createPayoutsForEventBooking`
        // already pays them the moment that booking reaches `completed`
        // (ADR-0002's hold-until-rendered design, same as the direct
        // PaymentIntent flow). Paying them here too — at "invoice paid",
        // before the service ever happens — was the bug: a provider got
        // transferred funds for a booking that could still be cancelled or
        // disputed. Only `sponsorship` has no such "rendered" checkpoint, so
        // it's the one source type this function still settles immediately.
        // Event lines (#264 T13.1): each Foxer's stored line price and the
        // EventFoxer's commission are paid by
        // PayoutSvc.createPayoutsForEventBooking at `completed`; the
        // FoxPassport fee and processing fee are never paid out. Sponsorships
        // stay as they are until Q8 is decided.
        if (item.sourceType !== PayoutSourceType.sponsorship) continue;
        // Fees can leave a tiny sponsorship with nothing to pay; Stripe
        // refuses a transfer under one centavo.
        if (toStripeAmount(payoutAmount, invoice.currency) <= 0) continue;

        const sponsorship = await tx.partnershipProposal.findUnique({
          where: { id: item.sourceId },
          include: { targetEvent: true, targetVenue: true },
        });
        const recipientId = sponsorship?.targetEvent
          ? sponsorship.targetEvent.organizerId
          : sponsorship?.targetVenue
            ? sponsorship.targetVenue.mayorId
            : "";
        if (!recipientId) continue; // Unable to resolve recipient

        // Idempotency guard: the @@unique([sourceType, sourceId, providerId])
        // constraint means calling this twice for the same provider/source
        // is a no-op the second time, so a retried webhook never double-pays.
        const payout = await tx.payout.upsert({
          where: {
            sourceType_sourceId_providerId: {
              sourceType: PayoutSourceType.sponsorship,
              sourceId: item.sourceId,
              providerId: recipientId,
            },
          },
          create: {
            providerId: recipientId,
            sourceType: PayoutSourceType.sponsorship,
            sourceId: item.sourceId,
            allocationAmount: itemAmount,
            platformFeeAmount: itemPlatformFee,
            gatewayFeeAmount: gatewayFee,
            payoutAmount: payoutAmount,
            currency: invoice.currency,
            autoSend: true,
          },
          update: {}, // already exists — no-op, this is the idempotency guard
        });
        ids.push(payout.id);
      }

      return ids;
    });

    // Fire transfers outside the transaction — Stripe calls shouldn't hold a
    // DB transaction open, and fireTransfer never throws (it records failure
    // on the row instead), so a partial failure here doesn't need a retry of
    // allocation itself.
    for (const id of payoutIds) {
      await PayoutSvc.fireTransfer(id, { paymentReference });
    }
  }
}
