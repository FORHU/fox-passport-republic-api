import Stripe from "stripe";
import {
  InvoiceSourceType,
  PayoutSourceType,
  Prisma,
  type Refund,
  RefundStatus,
} from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import { STRIPE_SECRET_KEY } from "../../config";
import { conflict, notFound } from "../../utils/errors";
import { fromStripeAmount } from "../../utils/currency";
import { announceToAdmins } from "../../infrastructure/socket/invalidate";
import { recordAudit, type AuditActor } from "../audit/audit.service";
import type { EventChargeLine } from "../payment/event-breakdown-snapshot";
import PaymentRepo from "../payment/payment.repository";
import PayoutDeductionRepo, {
  type DeductionOrder,
} from "../payout/payout-deduction.repository";
import PayoutSvc, { type EventDue } from "../payout/payout.service";
import { clawBackLineRefund } from "./line-refund-clawback";
import WalletReversalSvc from "../voice/wallet-reversal.service";
import RefundReviewRepo from "./refund-review.repository";
import {
  isLine,
  moneyOf,
  orderOf,
  type RefundTarget,
  shareOut,
  targetColumns,
} from "./refund-share";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

/** How far back the sweep looks for refunds whose webhook never came. */
const MISSED_DAYS = 7;

/** What a Stripe payment paid for. */
interface Paid {
  paymentId: string | null;
  assetBookingId?: string;
  serviceBookingId?: string;
  bookingIds: string[];
  sponsorshipId?: string;
}

/**
 * Refunds made in Stripe's dashboard (api#938). All refunds are meant to be
 * made in FoxPassport, but one made there is real money: it is recorded once,
 * counts towards what can still be refunded, and comes off the payouts of whoever
 * it was for. When that isn't clear, those payouts wait for an admin to say.
 */
export default class OutsideRefundSvc {
  /** Records the refunds of a Stripe payment that aren't ours. Safe to repeat. */
  static async importFor(intent: string): Promise<void> {
    const paid = await this.paidBy(intent);
    if (!paid) {
      // Tokens and voice packages pay no invoice, so they have no payout or
      // refund of ours: only what they bought is taken back.
      await WalletReversalSvc.sync(intent);
      return;
    }
    const found: Stripe.Refund[] = [];
    for await (const r of stripe.refunds.list({
      payment_intent: intent,
      limit: 100,
    })) {
      if (isOutside(r)) found.push(r);
    }
    // Oldest first, so what was still left is counted as it went.
    for (const r of found.sort((a, b) => a.created - b.created)) {
      await this.record(r, intent, paid);
    }
  }

  /** The sweep's: refunds whose webhook never arrived. */
  static async importMissed(): Promise<void> {
    const since = Math.floor(Date.now() / 1000) - MISSED_DAYS * 24 * 60 * 60;
    const outside = new Map<string, string>();
    for await (const r of stripe.refunds.list({
      created: { gte: since },
      limit: 100,
    })) {
      const intent =
        typeof r.payment_intent === "string"
          ? r.payment_intent
          : r.payment_intent?.id;
      if (intent && isOutside(r)) outside.set(r.id, intent);
    }
    const known = await prisma.refund.findMany({
      where: { providerReference: { in: [...outside.keys()] } },
      select: { providerReference: true },
    });
    for (const r of known) outside.delete(r.providerReference!);
    for (const intent of new Set(outside.values())) {
      await this.importFor(intent).catch((e) =>
        console.error(`Refunds of ${intent} couldn't be recorded`, e),
      );
    }
  }

  private static async paidBy(intent: string): Promise<Paid | null> {
    const payment = await prisma.payment.findUnique({
      where: { providerReference: intent },
      include: { invoice: { include: { items: true } } },
    });
    const paymentId = payment?.id ?? null;
    if (payment?.assetBookingId || payment?.serviceBookingId) {
      return {
        paymentId,
        assetBookingId: payment.assetBookingId ?? undefined,
        serviceBookingId: payment.serviceBookingId ?? undefined,
        bookingIds: [],
      };
    }
    const items = payment?.invoice?.items ?? [];
    const sponsorship = items.find(
      (i) => i.sourceType === InvoiceSourceType.sponsorship,
    );
    if (sponsorship) {
      return { paymentId, bookingIds: [], sponsorshipId: sponsorship.sourceId };
    }
    const ids = items.map((i) => i.sourceId);
    if (ids.length > 0) {
      const lines = { where: { id: { in: ids } }, select: { bookingId: true } };
      const rows = await Promise.all([
        prisma.eventAssetTransaction.findMany(lines),
        prisma.eventServiceTransaction.findMany(lines),
        prisma.eventVenueTransaction.findMany(lines),
        prisma.booking
          .findMany({ where: { id: { in: ids } }, select: { id: true } })
          .then((b) => b.map((x) => ({ bookingId: x.id }))),
      ]);
      const bookingIds = [
        ...new Set(rows.flat().flatMap((r) => r.bookingId ?? [])),
      ].sort();
      return { paymentId, bookingIds };
    }
    // An older booking names its payment itself.
    const own = {
      where: {
        OR: [{ stripePaymentId: intent }, { paymentTransactionId: intent }],
      },
      select: { id: true },
    };
    const [asset, service, booking] = await Promise.all([
      prisma.assetBooking.findFirst(own),
      prisma.serviceBooking.findFirst(own),
      prisma.booking.findUnique({
        where: { stripePaymentId: intent },
        select: { id: true },
      }),
    ]);
    if (asset) return { paymentId, assetBookingId: asset.id, bookingIds: [] };
    if (service) {
      return { paymentId, serviceBookingId: service.id, bookingIds: [] };
    }
    if (booking) return { paymentId, bookingIds: [booking.id] };
    return payment ? { paymentId, bookingIds: [] } : null;
  }

  private static async record(
    sr: Stripe.Refund,
    intent: string,
    paid: Paid,
  ): Promise<void> {
    const amount = new Prisma.Decimal(fromStripeAmount(sr.amount, sr.currency));
    const done = await prisma.$transaction(
      async (tx) => {
        // In the order every refund takes them (api#930).
        if (paid.bookingIds.length > 0) {
          await tx.$executeRaw`SELECT id FROM bookings WHERE id IN (${Prisma.join(paid.bookingIds)}) ORDER BY id FOR UPDATE`;
        } else if (paid.assetBookingId) {
          await tx.$executeRaw`SELECT id FROM asset_bookings WHERE id = ${paid.assetBookingId} FOR UPDATE`;
        } else if (paid.serviceBookingId) {
          await tx.$executeRaw`SELECT id FROM service_bookings WHERE id = ${paid.serviceBookingId} FOR UPDATE`;
        }
        if (paid.paymentId)
          await PaymentRepo.lockPayments([paid.paymentId], tx);
        if (await this.linkByHand(sr, intent, paid, amount, tx)) return null;
        const { dues, charged } = await PayoutSvc.duesForBookings(
          paid.bookingIds,
          tx,
        );
        const { count } = await tx.refund.createMany({
          data: [
            {
              paymentId: paid.paymentId,
              assetBookingId: paid.assetBookingId,
              serviceBookingId: paid.serviceBookingId,
              bookingId:
                paid.bookingIds.length === 1 ? paid.bookingIds[0] : null,
              amount,
              currency: sr.currency.toUpperCase(),
              status: RefundStatus.succeeded,
              reason: "Refunded in Stripe's dashboard",
              providerReference: sr.id,
              providerIntent: intent,
              external: true,
              createdAt: new Date(sr.created * 1000),
            },
          ],
          // Recorded already, by a webhook at the same moment.
          skipDuplicates: true,
        });
        if (count === 0) return null;
        const refund = await tx.refund.findUniqueOrThrow({
          where: { providerReference: sr.id },
        });
        // A gear or service booking has one owner: taken off below, as any
        // refund of it.
        if (paid.assetBookingId || paid.serviceBookingId) {
          return { refund, orders: [] };
        }
        const orders = paid.sponsorshipId
          ? await this.offSponsorship(refund, paid.sponsorshipId, tx)
          : await this.offBookings(refund, paid.bookingIds, dues, charged, tx);
        if (orders) {
          await PayoutDeductionRepo.record(orders, tx);
        } else {
          await RefundReviewRepo.open(
            {
              refundId: refund.id,
              bookingIds: paid.bookingIds,
              sourceId: paid.sponsorshipId,
            },
            tx,
          );
        }
        await tx.refund.update({
          where: { id: refund.id },
          data: { clawedBackAt: new Date() },
        });
        return { refund, orders: orders ?? [] };
      },
      { timeout: 30_000 },
    );
    if (!done) return;
    console.error(
      `[PAYMENT-ATTENTION] ${sr.id} was refunded in Stripe's dashboard (${amount.toFixed(2)} of ${intent}). Refund in FoxPassport instead`,
    );
    announceToAdmins("disputes");
    if (paid.paymentId) {
      await PaymentRepo.markRefundStatusFromRefunds(paid.paymentId);
    }
    await clawBackLineRefund(done.refund);
    await settle(done.orders);
  }

  /**
   * Admins used to refund in the dashboard and then record it by hand, which
   * took it off the payouts already: the same money, so the same refund.
   */
  private static async linkByHand(
    sr: Stripe.Refund,
    intent: string,
    paid: Paid,
    amount: Prisma.Decimal,
    tx: AppTransactionClient,
  ): Promise<boolean> {
    const seen = await tx.refund.count({
      where: { providerReference: sr.id },
    });
    if (seen > 0) return false;
    const whose: Prisma.RefundWhereInput[] = [
      ...(paid.paymentId ? [{ paymentId: paid.paymentId }] : []),
      // Older ones name only the booking.
      ...(paid.bookingIds.length > 0
        ? [{ paymentId: null, bookingId: { in: paid.bookingIds } }]
        : []),
      ...(paid.assetBookingId ? [{ assetBookingId: paid.assetBookingId }] : []),
      ...(paid.serviceBookingId
        ? [{ serviceBookingId: paid.serviceBookingId }]
        : []),
    ];
    if (whose.length === 0) return false;
    const byHand = await tx.refund.findMany({
      where: {
        OR: whose,
        amount,
        status: RefundStatus.succeeded,
        providerReference: null,
        rejectedAmount: null,
      },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (byHand.length === 0) return false;
    // One an admin rejected before that was told apart sent nothing.
    const rejected = await tx.auditLog.findMany({
      where: {
        action: "refund.dispute.reject",
        outcome: "allowed",
        targetId: { in: byHand.map((r) => r.id) },
      },
      select: { targetId: true },
    });
    const row = byHand.find((r) => !rejected.some((a) => a.targetId === r.id));
    if (!row) return false;
    await tx.refund.update({
      where: { id: row.id },
      data: {
        providerReference: sr.id,
        providerIntent: intent,
        external: true,
      },
    });
    return true;
  }

  /** Null when it isn't clear what it was for. */
  private static async offBookings(
    refund: Refund,
    bookingIds: string[],
    dues: EventDue[],
    charged: Map<string, EventChargeLine>,
    tx: AppTransactionClient,
  ): Promise<DeductionOrder[] | null> {
    // Every line was cancelled: nobody is paid for it.
    const lines = dues.filter(isLine);
    if (lines.length === 0) return [];
    const { paid, given } = await moneyOf(bookingIds, tx);
    if (given.gte(paid)) {
      // Nothing is left of what the client paid, so of no payout either,
      // whatever the refunds before this one were for.
      await RefundReviewRepo.close(
        { bookingIds: { hasSome: bookingIds } },
        { decision: "all_refunded" },
        tx,
      );
      return dues.map((d) => orderOf(refund, d, d.amount));
    }
    if (lines.length > 1) return null;
    return shareOut(refund, dues, charged, { kind: "booking" }, bookingIds, tx);
  }

  private static async offSponsorship(
    refund: Refund,
    proposalId: string,
    tx: AppTransactionClient,
  ): Promise<DeductionOrder[] | null> {
    const payout = await tx.payout.findFirst({
      where: { sourceType: PayoutSourceType.sponsorship, sourceId: proposalId },
    });
    if (!payout || payout.allocationAmount.lte(0)) return null;
    // It was paid without the fees, so it gives back its part of the refund.
    const net = payout.allocationAmount
      .sub(payout.platformFeeAmount)
      .sub(payout.gatewayFeeAmount);
    return [
      orderOf(
        refund,
        payout,
        refund.amount.mul(net).div(payout.allocationAmount),
      ),
    ];
  }

  /** The refunds that wait for an admin, with the items each may be for. */
  static async listUnassigned() {
    const reviews = await prisma.refundReview.findMany({
      where: { closedAt: null, refund: { status: RefundStatus.succeeded } },
      orderBy: { openedAt: "asc" },
      include: { refund: true },
      take: 100,
    });
    return Promise.all(
      reviews.map(async (r) => {
        const { dues, charged } = await PayoutSvc.duesForBookings(r.bookingIds);
        const names = await lineNames(dues.filter(isLine));
        return {
          refundId: r.refundId,
          amount: r.refund.amount.toNumber(),
          currency: r.refund.currency,
          refundedAt: r.refund.createdAt,
          stripeRefundId: r.refund.providerReference,
          bookingIds: r.bookingIds,
          sponsorshipId: r.sourceId,
          items: dues.filter(isLine).map((d) => ({
            id: d.sourceId,
            name: names.get(d.sourceId) ?? null,
            paid: charged.get(d.sourceId)?.lineTotal ?? d.amount.toNumber(),
          })),
        };
      }),
    );
  }

  /** An admin says what a dashboard refund was for. Once per refund. */
  static async assign(
    refundId: string,
    to: RefundTarget,
    actor: AuditActor,
  ): Promise<Refund> {
    const audit = (
      outcome: "allowed" | "refused",
      metadata: Record<string, unknown> = {},
    ) =>
      recordAudit({
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "refund.assign",
        targetId: refundId,
        outcome,
        metadata: { ...to, ...metadata },
      });
    try {
      const review = await prisma.refundReview.findUnique({
        where: { refundId },
      });
      if (!review) throw notFound("Refund to assign");
      const { refund, orders, dues } = await prisma.$transaction(async (tx) => {
        // One at a time, as each counts what the ones before it took.
        if (review.bookingIds.length > 0) {
          await tx.$executeRaw`SELECT id FROM bookings WHERE id IN (${Prisma.join(review.bookingIds)}) ORDER BY id FOR UPDATE`;
        }
        const { dues, charged } = await PayoutSvc.duesForBookings(
          review.bookingIds,
          tx,
        );
        const closed = await RefundReviewRepo.close(
          { refundId },
          {
            decision: to.kind,
            closedById: actor.userId,
            ...(to.kind === "line" && { lineId: to.lineId }),
          },
          tx,
        );
        if (!closed) {
          throw conflict(
            "This refund was already assigned",
            "REFUND_ALREADY_ASSIGNED",
          );
        }
        const refund = await tx.refund.findUniqueOrThrow({
          where: { id: refundId },
        });
        if (refund.status !== RefundStatus.succeeded) {
          throw conflict(
            "This refund didn't go through, so there is nothing to assign",
            "REFUND_NOT_SUCCEEDED",
          );
        }
        let orders: DeductionOrder[] = [];
        if (review.sourceId) {
          if (to.kind === "line") throw notFound("Booking item");
          if (to.kind === "booking") {
            const off = await this.offSponsorship(refund, review.sourceId, tx);
            if (!off) {
              throw conflict(
                "This sponsorship has no payout to take it off",
                "PAYOUT_NOT_FOUND",
              );
            }
            orders = off;
          }
        } else {
          orders = await shareOut(
            refund,
            dues,
            charged,
            to,
            review.bookingIds,
            tx,
          );
        }
        await PayoutDeductionRepo.record(orders, tx);
        const updated = await tx.refund.update({
          where: { id: refundId },
          data: targetColumns(to, dues),
        });
        return { refund: updated, orders, dues };
      });
      await audit("allowed", { amount: refund.amount.toString() });
      await settle(orders);
      await PayoutSvc.sendWaiting([
        ...review.bookingIds,
        ...dues.map((d) => d.sourceId),
        ...(review.sourceId ? [review.sourceId] : []),
      ]);
      return refund;
    } catch (e) {
      await audit("refused", { refusedBecause: (e as Error).message });
      throw e;
    }
  }
}

/** Went through, and wasn't made by a refund of ours, which name themselves. */
const isOutside = (r: Stripe.Refund) =>
  r.status === "succeeded" && !r.metadata?.refundId;

async function settle(orders: DeductionOrder[]): Promise<void> {
  for (const { providerId, sourceType, sourceId } of orders) {
    // The sweep takes off what is left open.
    await PayoutSvc.settleDeductions({
      providerId,
      sourceType,
      sourceId,
    }).catch((e) =>
      console.error(`Payout deduction failed for ${sourceId}`, e),
    );
  }
}

async function lineNames(lines: EventDue[]): Promise<Map<string, string>> {
  const where = { id: { in: lines.map((l) => l.sourceId) } };
  const name = { select: { name: true } };
  const [assets, services, venues] = await Promise.all([
    prisma.eventAssetTransaction.findMany({
      where,
      select: { id: true, asset: name },
    }),
    prisma.eventServiceTransaction.findMany({
      where,
      select: { id: true, service: name },
    }),
    prisma.eventVenueTransaction.findMany({
      where,
      select: { id: true, venue: name },
    }),
  ]);
  return new Map([
    ...assets.map((t) => [t.id, t.asset.name] as const),
    ...services.map((t) => [t.id, t.service.name] as const),
    ...venues.map((t) => [t.id, t.venue.name] as const),
  ]);
}
