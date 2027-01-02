import { AppError, notFound } from "../../utils/errors";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import { partnershipsLink } from "../../utils/notification-links";
import InvoiceSvc from "./invoice.service";
import CheckoutSvc from "./checkout.service";
import PaymentAttemptSvc from "./payment-attempt.service";
import PromotionSvc from "../promotion/promotion.service";
import PayoutSvc from "../payout/payout.service";
import PayoutDeductionRepo from "../payout/payout-deduction.repository";
import { queueRefund, sendRefunds } from "../refund/refund-outbox";
import RefundSvc from "../refund/refund.service";
import PaymentRepo from "./payment.repository";
import EventCancellationRepo, {
  SPONSORSHIP_CANCEL,
} from "./event-cancellation.repository";
import NotificationService from "../notifications/user-notification.service";
import { formatCurrency } from "../../utils/pricing";
import {
  InvoiceSourceType,
  PayoutSourceType,
  PartnershipType,
  PaymentStatus,
  Prisma,
} from "@prisma/client";

const REUSABLE_STATUSES = ["pending", "processing"] as const;

export default class PartnershipCheckoutSvc {
  /**
   * Generates a checkout session for an accepted Sponsorship Proposal.
   * Investments are deliberately excluded from marketplace fees and checkout here.
   *
   * Retry-safe in the same shape as `EventCheckoutSvc.createEventCheckout` —
   * reuses whatever invoice already exists for this proposal instead of
   * throwing on a double-click/retry.
   */
  static async createSponsorshipCheckout(
    proposalId: string,
    payerId: string,
    voucherCode?: string,
  ) {
    const proposal = await prisma.partnershipProposal.findUnique({
      where: { id: proposalId },
      include: {
        targetEvent: true,
      },
    });

    if (!proposal) throw notFound("Partnership Proposal");
    if (proposal.partnerId !== payerId) {
      throw new AppError(
        "Unauthorized: only the proposing partner may pay this proposal",
        403,
      );
    }
    if (proposal.status !== "accepted")
      throw new AppError("Proposal must be accepted before payment", 400);
    if (proposal.partnershipType !== PartnershipType.sponsorship) {
      throw new AppError(
        "Only sponsorship proposals can be processed through the standard checkout flow",
        400,
      );
    }
    if (!proposal.proposedAmount) {
      throw new AppError("Sponsorship proposal has no payable amount", 400);
    }
    if (
      proposal.targetEvent &&
      (proposal.targetEvent.eventStatus === "cancelled" ||
        proposal.targetEvent.eventStatus === "completed" ||
        proposal.targetEvent.endAt.getTime() <= Date.now())
    ) {
      throw new AppError(
        "Sponsorship checkout is unavailable for cancelled or ended events.",
        409,
        "SPONSORSHIP_EVENT_UNAVAILABLE",
      );
    }

    // Same reasoning as EventCheckoutSvc.createEventCheckout: serialize
    // concurrent callers for this proposal so the second one waits for the
    // first's whole find-or-create flow to commit, rather than both racing
    // past InvoiceSvc.createInvoice's own (per-call) double-invoicing guard.
    return prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`partnership-checkout:${proposal.id}`}, 0))`;

        const existing = await InvoiceSvc.findInvoiceForSource(
          InvoiceSourceType.sponsorship,
          proposal.id,
        );
        if (existing) {
          // Its owner's payout was taken back with it, so paying again would
          // reach nobody (api#956).
          if (await this.wasCancelled(proposal.id, tx)) {
            throw new AppError(
              "This sponsorship was cancelled. Send a new proposal to sponsor again.",
              409,
              "SPONSORSHIP_CANCELLED",
            );
          }
          if (existing.status === "paid") {
            throw new AppError(
              "This sponsorship has already been paid for.",
              409,
            );
          }
          if (
            (REUSABLE_STATUSES as readonly string[]).includes(existing.status)
          ) {
            await PaymentAttemptSvc.resolveInvoiceSessions(existing.id);
            const checkout = await CheckoutSvc.createCheckout(existing.id);
            return { ...checkout, invoice: existing };
          }
          // cancelled/failed/refunded — not blocking, falls through to a fresh invoice below.
        }

        // 1. Build Pricing Context
        // We use "sponsorship" as the transaction type so specific rules can be defined for it
        const pricingContext = {
          transactionType: "sponsorship",
          category: proposal.targetEvent?.eventCategory, // inherit event category if applicable
          voucherCode,
        };

        // 2. Create Invoice
        const invoice = await InvoiceSvc.createInvoice({
          payerId,
          pricingContext,
          items: [
            {
              amount: proposal.proposedAmount!,
              description: `Sponsorship for ${proposal.targetEventId ? "Event" : "Venue"}: ${proposal.id}`,
              sourceType: InvoiceSourceType.sponsorship,
              sourceId: proposal.id,
            },
          ],
        });

        // 3. Create Checkout Session
        const checkout = await CheckoutSvc.createCheckout(invoice.id);

        return { ...checkout, invoice };
      },
      { timeout: 15000 },
    );
  }

  /**
   * Cancels a paid sponsorship and refunds it in full — there's no
   * cancellation-policy concept for a sponsorship the way there is for a
   * timed rental (no per-provider tiers to prorate against), so this is a
   * simpler binary than `EventCheckoutSvc.cancelEvent`: either it's still
   * cancellable and gets refunded 100%, or it isn't.
   *
   * Cancellable up until the sponsored event starts, if this sponsorship
   * targets one — a venue-only sponsorship (no `targetEvent`) has no
   * natural cutoff, so it stays cancellable.
   */
  static async cancelSponsorship(proposalId: string, requesterId: string) {
    const proposal = await prisma.partnershipProposal.findUnique({
      where: { id: proposalId },
      include: { targetEvent: true, targetVenue: true },
    });
    if (!proposal) throw notFound("Partnership Proposal");
    if (proposal.partnerId !== requesterId) {
      throw new AppError(
        "Unauthorized: only the sponsoring partner may cancel this",
        403,
      );
    }
    if (
      proposal.targetEvent &&
      proposal.targetEvent.startAt.getTime() <= Date.now()
    ) {
      throw new AppError(
        "The sponsored event has already started — cancellation is no longer allowed",
        400,
      );
    }

    const invoice = await InvoiceSvc.findInvoiceForSource(
      InvoiceSourceType.sponsorship,
      proposalId,
    );
    if (
      invoice?.status === "refunded" ||
      invoice?.status === "partially_refunded"
    ) {
      throw new AppError("This sponsorship has already been refunded.", 409);
    }
    if (!invoice || invoice.status !== "paid") {
      if (invoice && invoice.status === "pending") {
        await InvoiceSvc.cancelInvoice(invoice.id);
      }
      return { refund: null };
    }

    // Claimed and recorded before Stripe is called, so a second cancellation
    // at the same moment refunds nothing, and a refund with no answer is sent
    // again with the same key (api#927).
    const paidTo = new Set<string>();
    const queued = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM invoices WHERE id = ${invoice.id} FOR UPDATE`;
      const { items, payments, status } = await tx.invoice.findUniqueOrThrow({
        where: { id: invoice.id },
        include: {
          items: true,
          payments: {
            where: {
              status: {
                in: [PaymentStatus.paid, PaymentStatus.partially_refunded],
              },
            },
          },
        },
      });
      // Its invoice reads paid again while the refund has failed.
      if (status !== "paid" || (await this.wasCancelled(proposalId, tx))) {
        throw new AppError("This sponsorship has already been refunded.", 409);
      }
      const [payment] = payments;
      const [invoiceItem] = items;
      if (!payment?.providerReference || !invoiceItem) {
        throw new AppError(
          "No successful payment found for this sponsorship's invoice.",
          400,
        );
      }
      await PaymentRepo.lockPayments([payment.id], tx);
      const refunded = await RefundSvc.refundedByPayment([payment.id], tx);
      // A voucher made the payment smaller than the sponsorship, and Stripe
      // refuses the whole of a refund that is too large.
      const amount = Prisma.Decimal.min(
        invoiceItem.amount,
        payment.amount.sub(refunded.get(payment.id) ?? 0),
      );
      if (amount.lte(0)) {
        throw new AppError("This sponsorship has already been refunded.", 409);
      }
      await tx.invoice.update({
        where: { id: invoice.id },
        data: { status: "partially_refunded" },
      });
      await PromotionSvc.releaseInvoiceRedemptions(invoice.id, tx);

      const payouts = await tx.payout.findMany({
        where: {
          sourceType: PayoutSourceType.sponsorship,
          sourceId: proposalId,
        },
        select: { providerId: true },
      });
      for (const p of payouts) paidTo.add(p.providerId);
      // Also when the payout isn't recorded yet: it finds this once it is.
      const owner =
        proposal.targetEvent?.organizerId ?? proposal.targetVenue?.mayorId;
      if (owner) paidTo.add(owner);
      const refund = await queueRefund(tx, {
        target: {},
        paymentId: payment.id,
        intent: payment.providerReference,
        amount,
        reason: "Sponsorship cancelled by partner",
        line: { invoiceItemId: invoiceItem.id },
        sendKey: `${SPONSORSHIP_CANCEL}${proposalId}`,
      });
      await PayoutDeductionRepo.record(
        [...paidTo].map((providerId) => ({
          key: `sponsorship-cancel:${proposalId}:${providerId}`,
          providerId,
          sourceType: PayoutSourceType.sponsorship,
          sourceId: proposalId,
          amount: invoiceItem.amount,
          // Undone with it, if the refund is rejected.
          refundId: refund.id,
        })),
        tx,
      );
      return refund;
    });
    // From the refund just recorded. One that ends later moves it again, and
    // the refund sweep does what a stop here leaves (api#956).
    await EventCancellationRepo.syncInvoice(invoice.id).catch((e) =>
      console.error(`Invoice ${invoice.id} not updated`, e),
    );
    const [refund] = await sendRefunds([queued]);

    for (const providerId of paidTo) {
      await PayoutSvc.settleDeductions({
        providerId,
        sourceType: PayoutSourceType.sponsorship,
        sourceId: proposalId,
      }).catch((e) =>
        console.error(
          `Payout reversal failed for sponsorship ${proposalId}`,
          e,
        ),
      );
    }

    NotificationService.create({
      userId: requesterId,
      type: "sponsorship_cancelled",
      title: "Sponsorship cancelled",
      message: `${proposal.title} was cancelled. ${formatCurrency(refund.amount.toNumber())} is being refunded.`,
      metadata: { link: partnershipsLink() },
    }).catch((e) =>
      console.error(
        "Failed to create sponsorship-cancellation notification",
        e,
      ),
    );

    return { refund };
  }

  /** Known by the refund it recorded, whatever became of that. */
  private static async wasCancelled(
    proposalId: string,
    tx: AppTransactionClient,
  ): Promise<boolean> {
    return !!(await tx.refund.findFirst({
      where: {
        invoiceItem: {
          sourceType: InvoiceSourceType.sponsorship,
          sourceId: proposalId,
        },
        sendKey: { startsWith: SPONSORSHIP_CANCEL },
      },
      select: { id: true },
    }));
  }
}
