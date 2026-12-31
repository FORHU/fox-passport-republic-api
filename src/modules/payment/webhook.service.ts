import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import PaymentPayoutSvc from "./payout.service";
import PaymentSvc from "./payment.service";
import PayableRepo from "./payable.repository";
import PaymentRepo from "./payment.repository";
import LatePaymentSvc from "../refund/late-payment.service";
import { SqsService } from "../../infrastructure/queue/sqs.service";

export default class WebhookSvc {
  /**
   * Idempotent wrapper for processing payment provider webhooks.
   * Prevents processing the same event twice.
   */
  static async processEventWithIdempotency(
    provider: string,
    providerEventId: string,
    eventType: string,
    payload: Prisma.InputJsonValue,
    processor: () => Promise<void>,
  ) {
    // 1. Create or retrieve the event record
    const eventRecord = await prisma.paymentProviderEvent.upsert({
      where: {
        provider_providerEventId: {
          provider,
          providerEventId,
        },
      },
      update: {},
      create: {
        provider,
        providerEventId,
        eventType,
        payload,
      },
    });

    // 2. Check if already processed
    if (eventRecord.processed) {
      console.log(
        `[WebhookSvc] Event ${providerEventId} already processed. Skipping.`,
      );
      return;
    }

    // 3. Process business logic
    await processor();

    // 4. Mark as processed
    await prisma.paymentProviderEvent.update({
      where: { id: eventRecord.id },
      data: {
        processed: true,
        processedAt: new Date(),
      },
    });
  }

  /**
   * Synchronizes Invoice and Checkout status based on a successful payment intent.
   * Records the selected payment method and publishes payment event to SQS.
   */
  static async handlePaymentSuccess(
    providerSessionId: string,
    providerReference: string,
    amountPaid: number,
    _currency: string,
    paymentMethod = "card",
  ) {
    const settled = await prisma.$transaction(async (tx) => {
      // 1. Find the active checkout
      const checkout = await tx.checkout.findUnique({
        where: { providerSessionId },
      });
      if (!checkout)
        throw new Error("Checkout not found for session " + providerSessionId);

      // 2. Mark checkout as completed
      await tx.checkout.update({
        where: { id: checkout.id },
        data: { status: "completed" },
      });

      // Stripe can repeat this after the money went back: what was refunded
      // stays refunded, and is never paid out (api#929).
      await tx.$executeRaw`SELECT id FROM invoices WHERE id = ${checkout.invoiceId} FOR UPDATE`;
      const givenBack: string[] = ["refunded", "partially_refunded"];
      const [billed, taken] = await Promise.all([
        tx.invoice.findUnique({
          where: { id: checkout.invoiceId },
          select: { status: true },
        }),
        tx.payment.findUnique({
          where: { providerReference },
          select: { status: true, refunds: { select: { sendKey: true } } },
        }),
      ]);
      // Given back whole when it landed: the refund sweep finishes that.
      if (LatePaymentSvc.gaveBack(providerReference, taken?.refunds)) {
        return null;
      }
      if (taken && billed && givenBack.includes(billed.status)) return null;

      // Cancelled before it landed: all of it goes back, no voucher is used and
      // nobody is paid (api#964). One already recorded was seen by the
      // cancellation, or given back here.
      const closed = await LatePaymentSvc.isClosed(checkout.invoiceId, tx);
      if (closed) {
        const took: string[] = ["paid", ...givenBack];
        if (taken && took.includes(taken.status)) return null;
        const paid = {
          status: "paid" as const,
          amount: amountPaid,
          method: paymentMethod,
          paidAt: new Date(),
        };
        const payment = await tx.payment.upsert({
          where: { providerReference },
          update: paid,
          create: {
            ...paid,
            invoiceId: checkout.invoiceId,
            provider: checkout.provider,
            providerReference,
          },
        });
        const { payerId } = await tx.invoice.findUniqueOrThrow({
          where: { id: checkout.invoiceId },
          select: { payerId: true },
        });
        const { bookingId } = closed;
        const refund = await LatePaymentSvc.queue(
          payment,
          _currency,
          bookingId,
          tx,
        );
        return {
          late: { refund, payerId, bookingId, why: "cancelled" as const },
        };
      }

      // Paid once already through another open page of the same invoice: this
      // one goes back, and the first stays as it is.
      const settledBefore = ["paid", ...givenBack];
      const first =
        billed &&
        settledBefore.includes(billed.status) &&
        // One already recorded as paid is the one that was kept.
        taken?.status !== "paid"
          ? await tx.payment.findFirst({
              where: {
                invoiceId: checkout.invoiceId,
                providerReference: { not: providerReference },
                status: { in: ["paid", "partially_refunded", "refunded"] },
              },
              select: { id: true },
            })
          : null;
      if (first) {
        const paid = {
          status: "paid" as const,
          amount: amountPaid,
          method: paymentMethod,
          paidAt: new Date(),
        };
        const payment = await tx.payment.upsert({
          where: { providerReference },
          update: paid,
          create: {
            ...paid,
            invoiceId: checkout.invoiceId,
            provider: checkout.provider,
            providerReference,
          },
        });
        const { payerId } = await tx.invoice.findUniqueOrThrow({
          where: { id: checkout.invoiceId },
          select: { payerId: true },
        });
        const refund = await LatePaymentSvc.queue(
          payment,
          _currency,
          null,
          tx,
          "duplicate",
        );
        return {
          late: { refund, payerId, bookingId: null, why: "duplicate" as const },
        };
      }

      // 3. Create or update the Payment record with selected method
      const _payment = await tx.payment.upsert({
        where: { providerReference },
        update:
          taken && givenBack.includes(taken.status)
            ? {}
            : {
                status: "paid",
                paidAt: new Date(),
                method: paymentMethod,
              },
        create: {
          invoiceId: checkout.invoiceId,
          amount: amountPaid,
          method: paymentMethod,
          provider: checkout.provider,
          providerReference,
          status: "paid",
          paidAt: new Date(),
        },
      });

      // 4. Update the Invoice status
      const invoice = await tx.invoice.update({
        where: { id: checkout.invoiceId },
        data: { status: "paid" },
        include: { items: true },
      });

      // 5. Confirm Voucher Redemption(s) if a discount was applied. Two
      // independent kinds, both only recorded now (payment actually
      // succeeded), never at invoice creation — an abandoned/cancelled
      // invoice must not consume a limited voucher's usage count:
      //
      //  - Blanket: a platform-wide code against the whole invoice.
      //    `invoice.discountAmount` is the *combined* total (blanket +
      //    every line item's own discount, see InvoiceSvc.createInvoice),
      //    so the blanket row's own amount must come from the snapshot,
      //    not that combined field, or the blanket voucher's analytics
      //    would double-count line-item discounts that aren't its own.
      //  - Per-item: a Foxer-owned code scoped to one line item in a
      //    multi-provider Event checkout (see InvoiceItem.discountAmount).
      const snapshot = invoice.discountSnapshot as {
        voucherId?: string;
        amount?: number;
      } | null;
      if (snapshot?.voucherId && (snapshot.amount ?? 0) > 0) {
        const existingBlanket = await tx.voucherRedemption.findFirst({
          where: { invoiceId: invoice.id, invoiceItemId: null },
        });
        if (!existingBlanket) {
          await tx.voucherRedemption.create({
            data: {
              voucherId: snapshot.voucherId,
              userId: invoice.payerId,
              invoiceId: invoice.id,
              discountAmount: snapshot.amount ?? 0,
              redeemedAt: new Date(),
            },
          });
        }
      }

      for (const item of invoice.items) {
        if (!item.voucherId || item.discountAmount.toNumber() <= 0) continue;

        const existingItemRedemption = await tx.voucherRedemption.findUnique({
          where: { invoiceItemId: item.id },
        });
        if (existingItemRedemption) continue;

        await tx.voucherRedemption.create({
          data: {
            voucherId: item.voucherId,
            userId: invoice.payerId,
            invoiceId: invoice.id,
            invoiceItemId: item.id,
            discountAmount: item.discountAmount,
            redeemedAt: new Date(),
          },
        });
      }

      // (Later: Emit a domain event or call business modules to transition their state based on Invoice paid)
      return { invoiceId: checkout.invoiceId };
    });

    if (!settled) return;
    if ("late" in settled && settled.late) {
      const { refund, payerId, bookingId, why } = settled.late;
      await LatePaymentSvc.send(refund, payerId, bookingId, why);
      return;
    }
    const { invoiceId } = settled as { invoiceId: string };

    // An event checkout pays a booking's lines: confirm the booking and
    // approve them, as every other way of paying does (api#562).
    // Partnership and sponsorship invoices bill no booking. Before payouts,
    // so a failure here is retried with the delivery like everything else.
    const bookingId = await PayableRepo.bookingIdForInvoice(invoiceId);
    if (bookingId) {
      await PaymentSvc.settleBooking(bookingId);
      // The checkout's invoice is the one that was paid: the placeholder
      // opened when the booking was made no longer bills anything (api#705).
      await PaymentRepo.retireSupersededBookingInvoices(bookingId, invoiceId);
    }

    // Outside the transaction above — allocatePayouts opens (and fires
    // Stripe transfers outside) its own transaction, and re-reads the
    // invoice/payment rows the block above just committed.
    await PaymentPayoutSvc.allocatePayouts(invoiceId);

    // Dispatch payment lifecycle event to Amazon SQS for asynchronous processing
    try {
      await SqsService.sendPaymentEvent({
        eventType: "payment.succeeded",
        invoiceId,
        providerReference,
        amount: amountPaid,
        currency: _currency,
        method: paymentMethod,
        timestamp: new Date().toISOString(),
      });
    } catch (sqsErr) {
      console.error(
        "[WebhookSvc] Non-fatal: Failed to enqueue payment event to SQS:",
        sqsErr,
      );
    }
  }

  /**
   * A Checkout Session that timed out before the payer ever completed it —
   * `checkout.session.expired`, distinct from a failed payment attempt.
   * Nobody tried and failed; nobody tried at all. Marks the Checkout
   * `expired` (mirroring `CheckoutSvc.expireCheckout`'s own state, reached
   * here by session id rather than checkout id) and leaves the Invoice and
   * any Payment rows untouched — same reasoning as `handlePaymentFailure`,
   * the payer can still retry via a fresh checkout on the same invoice.
   */
  static async handleCheckoutExpired(providerSessionId: string) {
    const checkout = await prisma.checkout.findUnique({
      where: { providerSessionId },
    });
    if (!checkout) return; // Silent return if not found, matching handlePaymentFailure.
    if (checkout.status !== "active") return; // already resolved (paid/expired/failed) — nothing to do.

    await prisma.checkout.update({
      where: { id: checkout.id },
      data: { status: "expired" },
    });
  }

  /**
   * A delayed payment that never arrived. The invoice stays open, so the payer
   * can start again. A checkout that was paid is never undone.
   */
  static async handleDelayedPaymentFailure(providerSessionId: string) {
    await prisma.checkout.updateMany({
      where: { providerSessionId, status: "active" },
      data: { status: "failed" },
    });
  }

  /**
   * Handles payment failure. Updates Checkout and Payment, but leaves Invoice intact for retry.
   */
  static async handlePaymentFailure(
    providerSessionId: string,
    providerReference: string,
  ) {
    await prisma.$transaction(async (tx) => {
      const checkout = await tx.checkout.findUnique({
        where: { providerSessionId },
      });
      if (!checkout) return; // Silent return if not found

      await tx.checkout.update({
        where: { id: checkout.id },
        data: { status: "failed" },
      });

      if (providerReference) {
        await tx.payment.upsert({
          where: { providerReference },
          update: { status: "failed" },
          create: {
            invoiceId: checkout.invoiceId,
            amount: 0,
            method: "card",
            provider: checkout.provider,
            providerReference,
            status: "failed",
          },
        });
      }
    });
  }
}
