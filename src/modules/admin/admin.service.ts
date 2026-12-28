import Stripe from "stripe";
import {
  AssetStatus,
  EventTemplateStatus,
  ItemBookingStatus,
  PaymentStatus,
  PayoutSourceType,
  Prisma,
  type Refund,
  RefundStatus,
  RoleType,
  ServiceStatus,
  SystemRole,
  VenueStatus,
} from "@prisma/client";
import AdminRepo, { queuePage } from "./admin.repository";
import EventRequestSvc from "../event-request/event-request.service";
import RefundSvc from "../refund/refund.service";
import PayableRepo from "../payment/payable.repository";
import { eventBreakdownLines } from "../payment/event-breakdown-snapshot";
import {
  appliedSwaps,
  invoicedLine,
  paidBesideInvoice,
  replacedLines,
  spreadRefund,
  withReplacements,
} from "../payment/replaced-lines";
import { shareOf } from "../pricing/event-breakdown";
import { prisma } from "../../utils/prisma";
import { STRIPE_SECRET_KEY } from "../../config";
import { toStripeCents } from "../../utils/pricing";
import IdempotencySvc from "../idempotency/idempotency.service";
import { AppError } from "../../utils/errors";
import { requireRejectionReason } from "../../utils/rejection-reason";
import { recordAudit, type AuditActor } from "../audit/audit.service";
import AppointmentService from "../appointment/appointment.service";
import AccountDeletionSvc from "../account-deletion/account-deletion.service";
import { userCache } from "../../utils/cache-namespaces";
import NotificationService from "../notifications/user-notification.service";

type ModerationTarget =
  "venue" | "asset" | "service" | "eventTemplate" | "event";

async function recordModerationDecision(
  actor: AuditActor | undefined,
  actorRole: string | undefined,
  targetType: ModerationTarget,
  targetId: string,
  decision: "approve" | "reject",
  previousStatus: string | null,
  newStatus: string,
  reason?: string,
) {
  if (!actor) return;
  await recordAudit({
    actorId: actor.userId,
    actorEmail: actor.email,
    action: `moderation.${targetType}.${decision}`,
    targetId,
    outcome: "allowed",
    metadata: {
      targetType,
      decision,
      previousStatus,
      newStatus,
      actorRole: actorRole ?? null,
      // D6: a rejection's reason is part of its audit record.
      ...(reason ? { reason } : {}),
    },
  });
}

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});
import { cached } from "../../utils/cache.util";
import {
  ADMIN_CACHE_KEYS,
  adminCache,
  invalidateAdminQueues,
} from "./admin-cache";
import { notifyDecision } from "../notifications/decision-notification";
import { sendDecisionEmail } from "../notifications/decision-email";
import { hasLocation, venueRequired } from "../event-template/package-venue";
import EventTemplateRepo from "../event-template/event-template.repository";
import EventTemplateSvc from "../event-template/event-template.service";
import { suppliersNotReadyMessage } from "../event-template/suppliers-not-ready";
import {
  announceAdminQueueChanged,
  announceToAdmins,
  announceToUser,
} from "../../infrastructure/socket/invalidate";

/**
 * Read logic for the admin surface, and the only place its caching lives.
 *
 * These endpoints were the heaviest reads in the API and had no service layer
 * to sit in - the controller talked to `prisma` directly. The queries moved to
 * `admin.repository`; the shaping and the caching are here.
 *
 * ## Two different caching arguments in one file
 *
 * `getStats` is expensive and nobody is waiting on it: a dashboard number that
 * is a minute old is still a useful dashboard number, so it expires and is
 * never invalidated.
 *
 * The queues are the opposite. An admin resolves a dispute and looks straight
 * back at the list; if their own action has not landed they will reasonably
 * conclude the tool is broken. Those are invalidated by the write paths as well
 * as expiring, and their TTLs are short, because being wrong here costs trust
 * in the console rather than a slightly stale count.
 */

/**
 * `stats` is still a named key: there is exactly one of it, it is never
 * invalidated, and it expires on its own.
 *
 * The queues are no longer named. They carry a page and a page size now, so the
 * set of keys that exists for "the disputes queue" is unbounded and unknowable
 * from a write that approved one row — which is the situation `versionedCache`
 * exists for, and the reason it is the safer shape rather than merely the
 * cheaper one: one invalidation point to get right instead of one per key.
 */
export { ADMIN_CACHE_KEYS };

const STATS_TTL = 60;
const QUEUE_TTL = 30;

export interface AdminStats {
  totalUsers: number;
  totalVenues: number;
  activeEvents: number;
  pendingApprovals: number;
  /**
   * A string, deliberately. The underlying sums are `Prisma.Decimal`, which
   * cannot survive a JSON round-trip as itself - it would come back from the
   * cache as a string while the uncached path returned a Decimal, and the two
   * responses would differ in type depending on cache state. Serialising it
   * here makes both paths identical, and it was already reaching the client as
   * a string via Decimal's own `toJSON`.
   */
  totalRevenue: string;
  totalBookings: number;
  bookingsByDay: number[];
  categoryStats: { category: string | null; count: number }[];
}

export default class AdminSvc {
  static async getStats(): Promise<AdminStats> {
    return cached(ADMIN_CACHE_KEYS.stats, STATS_TTL, () => this.computeStats());
  }

  private static async computeStats(): Promise<AdminStats> {
    const {
      totalUsers,
      totalVenues,
      totalEventTemplates,
      pendingRoleRequests,
      bookingTotals,
      bookingsByDayOfWeek,
      serviceBookings,
      assetBookings,
      categoryGroups,
    } = await AdminRepo.findStatsInputs();

    const eventRevenue =
      bookingTotals._sum.totalAmount ?? new Prisma.Decimal(0);
    const serviceRevenue =
      serviceBookings._sum.totalAmount ?? new Prisma.Decimal(0);
    const assetRevenue =
      assetBookings._sum.totalAmount ?? new Prisma.Decimal(0);
    const totalRevenue = eventRevenue.add(serviceRevenue).add(assetRevenue);

    // Bookings per day-of-week (0=Sun … 6=Sat), last 30 days. The database
    // counted them; this only puts the rows it found into a fixed seven-slot
    // array, because a day with no bookings has no row.
    const bookingsByDay = [0, 0, 0, 0, 0, 0, 0];
    for (const { dow, count } of bookingsByDayOfWeek) {
      if (dow >= 0 && dow <= 6) bookingsByDay[dow] = Number(count);
    }

    return {
      totalUsers,
      totalVenues,
      activeEvents: totalEventTemplates,
      pendingApprovals: pendingRoleRequests,
      totalRevenue: totalRevenue.toString(),
      totalBookings: bookingTotals._count._all,
      bookingsByDay,
      categoryStats: categoryGroups.map((g) => ({
        category: g.eventCategory,
        count: g._count.id,
      })),
    };
  }

  /**
   * The queues, paginated.
   *
   * Each returns `{ rows, total, page, limit, totalPages }`. `total` is the
   * part that was missing rather than the paging: a capped queue showed 500
   * rows and stopped, and looked exactly like a queue that happened to have
   * 500 rows in it.
   *
   * The key is built from the *clamped* page, not from what arrived on the
   * query string — `queuePage` decides both — so `?limit=1e9` cannot mint its
   * own cache entry holding the same rows as `?limit=200`.
   */
  static async getDisputes(page?: number, limit?: number) {
    return this.pagedQueue("disputes", page, limit, (skip, take) =>
      AdminRepo.findDisputedRefunds(skip, take),
    );
  }

  static async getAllRefunds(page?: number, limit?: number) {
    return this.pagedQueue("refunds", page, limit, (skip, take) =>
      AdminRepo.findAllRefunds(skip, take),
    );
  }

  static async getAssetBookingDisputes(page?: number, limit?: number) {
    return this.pagedQueue("disputes:asset", page, limit, (skip, take) =>
      AdminRepo.findDisputedAssetBookings(skip, take),
    );
  }

  static async getServiceBookingDisputes(page?: number, limit?: number) {
    return this.pagedQueue("disputes:service", page, limit, (skip, take) =>
      AdminRepo.findDisputedServiceBookings(skip, take),
    );
  }

  static async getEventTemplates(
    status?: EventTemplateStatus,
    page?: number,
    limit?: number,
  ) {
    return this.pagedQueue(
      `event-templates:${status ?? "all"}`,
      page,
      limit,
      (skip, take) => AdminRepo.findEventTemplates(status, skip, take),
    );
  }

  /** The shared shape of the five above: clamp, cache, and report the total. */
  private static async pagedQueue<T>(
    name: string,
    page: number | undefined,
    limit: number | undefined,
    load: (skip: number, take: number) => Promise<{ rows: T[]; total: number }>,
  ) {
    const clamped = queuePage(page, limit);
    const { rows, total } = await adminCache.cached(
      `${name}:${clamped.page}:${clamped.limit}`,
      QUEUE_TTL,
      () => load(clamped.skip, clamped.limit),
    );
    return {
      rows,
      total,
      page: clamped.page,
      limit: clamped.limit,
      totalPages: Math.max(1, Math.ceil(total / clamped.limit)),
    };
  }

  /**
   * Called by every admin write that changes what a queue shows.
   *
   * Deliberately blunt: it drops all of them rather than reasoning about which
   * queue a given approval touched. The lists are small and refill in one
   * query, and a precise map of write-to-queue is the thing that rots silently
   * the first time someone adds an endpoint.
   */
  static async invalidateQueues(): Promise<void> {
    await invalidateAdminQueues();
  }

  // ─── DECISIONS ────────────────────────────────────────────────────────────
  //
  // Eighteen endpoints' worth of "update a row, then tell everyone" used to sit
  // in the controller, each repeating the same four steps in the same order.
  // They are here now (§0b), and `settled()` below is that shared tail, written
  // once.

  /**
   * What every approval and rejection does after the write.
   *
   * The order matters and is the order the controller used: the admin queues
   * are retired *before* anything is announced, because the console refetches
   * the moment the socket message lands, and an announcement that arrives ahead
   * of the invalidation shows the admin their own action undone.
   *
   * `notifyDecision` and `sendDecisionEmail` are deliberately not awaited -
   * they were not before either. The decision is committed by the time we get
   * here, and a mail provider having a bad minute must not turn it into a 500.
   */
  private static async settled(decision: {
    ownerId: string | null | undefined;
    channel: "venues" | "events";
    entity: "venue" | "item" | "service" | "event template" | "event";
    emailEntity: "venue" | "asset" | "service" | "eventTemplate" | "event";
    id: string;
    approved: boolean;
    reason?: string;
  }): Promise<void> {
    announceAdminQueueChanged();
    await this.invalidateQueues();
    announceToUser(decision.ownerId, decision.channel);

    if (decision.ownerId) {
      notifyDecision({
        userId: decision.ownerId,
        entity: decision.entity,
        approved: decision.approved,
        reason: decision.reason,
      });
    }

    sendDecisionEmail({
      entity: decision.emailEntity,
      id: decision.id,
      approved: decision.approved,
      reason: decision.reason,
    });
  }

  /**
   * A refund row changed: every admin's Disputes and Refunds tables are stale,
   * and so is the citizen's own booking.
   *
   * The refund carries only `bookingId`, so the owner costs one extra query.
   * That is deliberately preferred to widening what `RefundSvc` returns - those
   * rows are sent straight back to the client as `data`, and the screens parse
   * them.
   */
  static async announceRefundChanged(
    bookingId: string | null | undefined,
  ): Promise<void> {
    announceToAdmins("disputes");
    await this.invalidateQueues();
    if (!bookingId) return;

    try {
      const booking = await AdminRepo.findBookingOwner(bookingId);
      announceToUser(booking?.userId, "bookings");
    } catch (e) {
      // Best-effort, like every other announcement: the decision is committed.
      console.error("Failed to announce a refund change:", e);
    }
  }

  /** Approve retries the refund at Stripe; reject settles it by hand. */
  static async resolveDispute(
    id: string,
    action: "approve" | "reject",
    actor: AuditActor,
    rawReason?: string,
  ) {
    const reason =
      action === "reject" ? requireRejectionReason(rawReason) : undefined;
    const updated =
      action === "approve"
        ? await RefundSvc.retryRefund(id, actor.userId)
        : await AdminRepo.resolveRefund(id, {
            resolvedBy: actor.userId,
            reason: reason!,
          });

    if (action === "reject" && reason) {
      await recordAudit({
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "refund.dispute.reject",
        targetId: id,
        outcome: "allowed",
        metadata: { reason },
      });

      try {
        if (updated.bookingId) {
          const bookingOwner = await AdminRepo.findBookingOwner(
            updated.bookingId,
          );
          if (bookingOwner?.userId) {
            await NotificationService.create({
              userId: bookingOwner.userId,
              type: "refund_dispute_rejected",
              title: "Refund request rejected",
              message: `Your failed refund dispute was rejected. Reason: ${reason}`,
              metadata: { refundId: id, bookingId: updated.bookingId },
            });
          }
        }
      } catch (error) {
        // The refund decision is committed; notification failure must not
        // turn it into a 500 or invite a duplicate admin action.
        console.error("Failed to notify refund dispute owner:", error);
      }
    }

    await this.announceRefundChanged(updated.bookingId);
    return updated;
  }

  static async retryRefund(id: string, adminId: string) {
    const result = await RefundSvc.retryRefund(id, adminId);
    await this.announceRefundChanged(result.bookingId);
    return result;
  }

  static async resolveManualRefund(
    id: string,
    adminId: string,
    notes: string,
    adminEmail = "",
  ) {
    const audit = (
      outcome: "allowed" | "refused",
      metadata: Record<string, unknown> = {},
    ) =>
      recordAudit({
        actorId: adminId,
        actorEmail: adminEmail,
        action: "refund.resolve_manual",
        targetId: id,
        outcome,
        metadata: { notes, ...metadata },
      });
    let result;
    try {
      result = await RefundSvc.resolveManual(id, adminId, notes);
    } catch (err) {
      await audit("refused", { refusedBecause: (err as Error).message });
      throw err;
    }
    await audit("allowed", {
      bookingId: result.bookingId,
      amount: result.amount.toString(),
    });
    await this.announceRefundChanged(result.bookingId);
    return result;
  }

  /**
   * A whole-booking bookkeeping refund: no Stripe call (DEC-004 keeps it a
   * record), but it may never say more went back than was paid. The amount
   * is capped at the payment's remaining refundable balance — what was
   * captured, minus refunds that succeeded or are still pending — read under
   * a lock on the payment row, so concurrent requests see each other's
   * refunds. Every attempt, allowed or refused, is written to the audit log.
   */
  static async createManualRefund(data: {
    bookingId: string;
    amount: number;
    reason: string;
    adminId: string;
    adminEmail?: string;
    paymentId?: string;
    idempotencyKey?: string;
  }) {
    if (!data.idempotencyKey) return this.executeManualRefund(data);

    const endpoint = "POST /admin/refunds/manual";
    const claim = await IdempotencySvc.claim({
      endpoint,
      idempotencyKey: data.idempotencyKey,
      requesterId: data.adminId,
      requestPayload: {
        bookingId: data.bookingId,
        paymentId: data.paymentId ?? null,
        amount: data.amount,
      },
    });
    if (claim.status === "cached") return claim.responseBody;
    if (claim.status === "in_progress") {
      throw new AppError(
        "A refund request with this idempotency key is already in progress",
        409,
      );
    }
    try {
      const result = await this.executeManualRefund(data);
      await IdempotencySvc.complete({
        endpoint,
        idempotencyKey: data.idempotencyKey,
        executionToken: claim.executionToken,
        status: "succeeded",
        responseBody: result,
      });
      return result;
    } catch (err) {
      await IdempotencySvc.complete({
        endpoint,
        idempotencyKey: data.idempotencyKey,
        executionToken: claim.executionToken,
        status: "failed",
      });
      throw err;
    }
  }

  private static async executeManualRefund(data: {
    bookingId: string;
    amount: number;
    reason: string;
    adminId: string;
    adminEmail?: string;
    paymentId?: string;
  }) {
    const amount = new Prisma.Decimal(data.amount);
    const audit = (
      outcome: "allowed" | "refused",
      metadata: Record<string, unknown>,
    ) =>
      recordAudit({
        actorId: data.adminId,
        actorEmail: data.adminEmail ?? "",
        action: "refund.manual",
        targetId: data.bookingId,
        outcome,
        metadata: { amount: amount.toString(), ...metadata },
      });

    let refused: Record<string, unknown> | null = null;
    try {
      if (amount.lte(0)) {
        throw new AppError("Refund amount must be greater than zero", 400);
      }

      // A booking's payments hang off its invoices.
      const invoiceIds = await PayableRepo.invoiceIdsForBooking(data.bookingId);
      const refund = await prisma.$transaction(async (tx) => {
        // `Refund.paymentId` is required: an admin picks a booking (and, when
        // it has more than one paid payment, which one), not a payment row.
        const paid = await tx.payment.findMany({
          where: { invoiceId: { in: invoiceIds }, status: PaymentStatus.paid },
          select: { id: true },
          orderBy: { createdAt: "desc" },
        });
        if (paid.length === 0) {
          throw new AppError("This booking has no paid payment to refund", 409);
        }
        let paymentId = data.paymentId;
        if (paymentId) {
          if (!paid.some((p) => p.id === paymentId)) {
            throw new AppError(
              "That payment is not a paid payment of this booking",
              409,
            );
          }
        } else if (paid.length > 1) {
          throw new AppError(
            "This booking has more than one paid payment: name the payment to refund",
            409,
          );
        } else {
          paymentId = paid[0].id;
        }

        // Lock, then read fresh: a concurrent refund that got here first has
        // committed, and its amount is in the sum below.
        await tx.$executeRaw`SELECT id FROM payments WHERE id = ${paymentId} FOR UPDATE`;
        const payment = await tx.payment.findUniqueOrThrow({
          where: { id: paymentId },
          select: {
            id: true,
            amount: true,
            status: true,
            invoice: { select: { currency: true } },
          },
        });
        const currency = payment.invoice?.currency ?? "PHP";
        if (payment.status !== PaymentStatus.paid) {
          throw new AppError("This payment is no longer paid", 409);
        }
        const refunded = await tx.refund.aggregate({
          _sum: { amount: true },
          where: {
            paymentId,
            status: { in: [RefundStatus.succeeded, RefundStatus.pending] },
          },
        });
        // Legacy rows can already exceed the payment (refunds recorded before
        // this cap existed); report that as nothing left, not a negative.
        const remaining = Prisma.Decimal.max(
          payment.amount.sub(refunded._sum.amount ?? 0),
          0,
        );
        if (amount.gt(remaining)) {
          refused = {
            paymentId,
            paid: payment.amount.toString(),
            currency,
            remaining: remaining.toString(),
          };
          throw new AppError(
            `Refund amount exceeds the remaining refundable balance for this payment (remaining: ${remaining.toFixed(2)} ${currency})`,
            409,
            "REFUND_EXCEEDS_REMAINING",
          );
        }

        const created = await AdminRepo.createManualRefund(
          {
            bookingId: data.bookingId,
            paymentId,
            amount: data.amount,
            reason: data.reason,
          },
          tx,
        );
        return {
          created,
          meta: {
            paymentId,
            refundId: created.id,
            paid: payment.amount.toString(),
            currency,
            remainingAfter: remaining.sub(amount).toString(),
          },
        };
      });

      await audit("allowed", refund.meta);
      await this.announceRefundChanged(refund.created.bookingId);
      return refund.created;
    } catch (err) {
      await audit("refused", {
        paymentId: data.paymentId ?? null,
        ...(refused ?? {}),
        error: (err as Error).message,
      });
      throw err;
    }
  }

  /**
   * Itemized refund for a single asset/service transaction — distinct from
   * `createManualRefund` above, which is a whole-booking bookkeeping record
   * with no Stripe call and no remaining-balance check. This is the Phase B
   * marketplace admin capability: refund amount validated against what's
   * actually left refundable on this one line item, and an actual Stripe
   * refund is issued, not just recorded.
   *
   * Not described as escrow or buyer-protected: this does not (and cannot)
   * claw back a payout already made to the provider — see the module-level
   * note on `stripe.refunds.create` below.
   */
  static async createItemizedRefund(data: {
    kind: "asset" | "service";
    transactionId: string;
    amount: number;
    reason: string;
    adminId: string;
    idempotencyKey: string;
  }) {
    const claim = await IdempotencySvc.claim({
      endpoint: "POST /admin/transactions/:id/refund",
      idempotencyKey: data.idempotencyKey,
      requesterId: data.adminId,
      requestPayload: {
        kind: data.kind,
        transactionId: data.transactionId,
        amount: data.amount,
      },
    });
    if (claim.status === "cached") return claim.responseBody;
    if (claim.status === "in_progress") {
      throw new Error(
        "A refund request with this idempotency key is already in progress",
      );
    }

    try {
      const result = await this.executeItemizedRefund(data);
      await IdempotencySvc.complete({
        endpoint: "POST /admin/transactions/:id/refund",
        idempotencyKey: data.idempotencyKey,
        executionToken: claim.executionToken,
        status: "succeeded",
        responseBody: result,
      });
      return result;
    } catch (err) {
      await IdempotencySvc.complete({
        endpoint: "POST /admin/transactions/:id/refund",
        idempotencyKey: data.idempotencyKey,
        executionToken: claim.executionToken,
        status: "failed",
      });
      throw err;
    }
  }

  private static async executeItemizedRefund(data: {
    kind: "asset" | "service";
    transactionId: string;
    amount: number;
    reason: string;
    adminId: string;
  }) {
    if (data.amount <= 0)
      throw new Error("Refund amount must be greater than zero");

    // Lock the transaction row (same FOR UPDATE + fresh-read pattern as
    // TransactionStatusSvc/AvailabilitySvc) so two admins acting on the
    // same item at once can't both approve a refund that exceeds what's
    // actually left — the second one's own recompute, done after the first
    // has committed, sees the reduced remaining balance. Its booking is locked
    // first, as a Supplier swap does, so none is applied meanwhile (api#924).
    const { queued, share, alreadyPaidOut } = await prisma.$transaction(
      async (tx) => {
        const found =
          data.kind === "asset"
            ? await tx.eventAssetTransaction.findUnique({
                where: { id: data.transactionId },
                select: { bookingId: true },
              })
            : await tx.eventServiceTransaction.findUnique({
                where: { id: data.transactionId },
                select: { bookingId: true },
              });
        if (found?.bookingId) {
          await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${found.bookingId} FOR UPDATE`;
        }
        if (data.kind === "asset") {
          await tx.$executeRaw`SELECT id FROM event_asset_transactions WHERE id = ${data.transactionId} FOR UPDATE`;
        } else {
          await tx.$executeRaw`SELECT id FROM event_service_transactions WHERE id = ${data.transactionId} FOR UPDATE`;
        }

        const row =
          data.kind === "asset"
            ? await tx.eventAssetTransaction.findUnique({
                where: { id: data.transactionId },
              })
            : await tx.eventServiceTransaction.findUnique({
                where: { id: data.transactionId },
              });
        if (!row) throw new Error("Transaction not found");

        // The Event's lines of this kind: a replacement is always the same
        // kind as the line it replaced.
        const lines =
          data.kind === "asset"
            ? await tx.eventAssetTransaction.findMany({
                where: { eventId: row.eventId },
              })
            : await tx.eventServiceTransaction.findMany({
                where: { eventId: row.eventId },
              });
        const swapped = await appliedSwaps(row.eventId, undefined, tx);
        const live = new Set(
          lines.filter((l) => l.status !== "cancelled").map((l) => l.id),
        );
        if (replacedLines(swapped, (id) => live.has(id)).has(row.id)) {
          let current = row.id;
          for (const s of swapped.values()) {
            // Oldest swap first, so this follows the line to its last one.
            if (s.from === current) current = s.to;
          }
          throw new Error(
            `This item's Supplier was replaced. Refund the item that took its place instead: ${current}`,
          );
        }

        // A replacement is on no invoice itself: the line it replaced is.
        const chain = [row.id];
        for (
          let swap = swapped.get(row.id);
          swap && !chain.includes(swap.from);
          swap = swapped.get(swap.from)
        ) {
          chain.push(swap.from);
        }
        // One partly refunded still holds the rest.
        const held: PaymentStatus[] = ["paid", "partially_refunded"];
        const items = await tx.invoiceItem.findMany({
          where: {
            sourceType:
              data.kind === "asset"
                ? "event_asset_transaction"
                : "event_service_transaction",
            sourceId: { in: chain },
            invoice: { payments: { some: { status: { in: held } } } },
          },
          include: {
            invoice: {
              include: {
                payments: {
                  where: { status: { in: held } },
                  orderBy: { paidAt: "desc" },
                  take: 1,
                },
              },
            },
          },
        });
        const invoicedAs = chain.find((id) =>
          items.some((i) => i.sourceId === id),
        );
        const invoiceItem = items.find((i) => i.sourceId === invoicedAs);
        const invoicePayment = invoiceItem?.invoice.payments[0];
        if (!invoiceItem || !invoicePayment) {
          throw new Error(
            "No paid payment found for this item — nothing to refund",
          );
        }

        const beside = await paidBesideInvoice(
          row.eventId,
          row.bookingId ? [row.bookingId] : [],
          invoicePayment.id,
          tx,
        );
        const origin = invoicedLine(
          row.id,
          beside.swaps,
          (id) => id === invoiceItem.sourceId,
        )!;

        // Counts `pending` refunds too, not just `succeeded` — the Stripe
        // confirmation that flips a refund to `succeeded` happens AFTER this
        // transaction commits (never call Stripe while holding a lock), so a
        // refund is already committing that amount the moment its row is
        // created here, same principle as AvailabilitySvc's reserving-status
        // set. Counting only `succeeded` left a real window where two
        // concurrent admin refunds could each see the full balance still
        // available — caught by this module's own concurrency test, not
        // assumed safe.
        const countedStatuses: RefundStatus[] = [
          RefundStatus.pending,
          RefundStatus.succeeded,
        ];
        // Every refund already on this line: an admin's (tagged with the
        // transaction) and an Event cancellation's (tagged with the invoice
        // item), so the same money is never refunded twice.
        const alreadyRefunded = await tx.refund.aggregate({
          _sum: { amount: true },
          where: {
            status: { in: countedStatuses },
            OR: [
              { invoiceItemId: invoiceItem.id },
              data.kind === "asset"
                ? { assetTransactionId: { in: chain } }
                : { serviceTransactionId: { in: chain } },
            ],
          },
        });
        // What the client was charged for this line, from the invoice they
        // paid: with the per-line breakdown (#264), the Foxer price plus its
        // commission, FoxPassport fee and processing fee, all refundable
        // (D10). An older invoice charged the item amount only. A replacement
        // counts as the line it replaced, moved by the difference (api#924).
        const line = withReplacements(
          eventBreakdownLines(invoiceItem.invoice.platformFeeSnapshot),
          beside.swaps,
          lines,
        ).get(row.id);
        const linePaid = line
          ? new Prisma.Decimal(line.lineTotal)
          : origin.delta.add(invoiceItem.amount);
        const lineLeft = linePaid.sub(alreadyRefunded._sum?.amount ?? 0);

        const payments =
          origin.replaced.length > 0
            ? [...beside.payments, invoicePayment]
            : [invoicePayment, ...beside.payments];
        const { parts, short } = spreadRefund(
          new Prisma.Decimal(data.amount),
          payments,
          await RefundSvc.refundedByPayment(
            payments.map((p) => p.id),
            tx,
          ),
        );
        const remaining = Prisma.Decimal.max(
          0,
          Prisma.Decimal.min(
            lineLeft,
            // What the payments hold only matters when they fall short.
            short.gt(0) ? new Prisma.Decimal(data.amount).sub(short) : lineLeft,
          ),
        ).toNumber();
        if (data.amount > remaining) {
          throw new Error(
            `Refund amount exceeds the remaining refundable balance for this item (remaining: ${remaining})`,
          );
        }

        const refunds: {
          id: string;
          amount: Prisma.Decimal;
          intent: string;
        }[] = [];
        for (const part of parts) {
          if (!part.from.providerReference) {
            throw new Error(
              "Payment has no provider reference — cannot issue a Stripe refund",
            );
          }
          const refund = await tx.refund.create({
            data: {
              paymentId: part.from.id,
              bookingId: row.bookingId ?? undefined,
              invoiceItemId: invoiceItem.id,
              amount: part.amount,
              reason: data.reason,
              status: "pending",
              initiatedByAdminId: data.adminId,
              ...(data.kind === "asset"
                ? { assetTransactionId: data.transactionId }
                : { serviceTransactionId: data.transactionId }),
            },
          });
          refunds.push({
            id: refund.id,
            amount: part.amount,
            intent: part.from.providerReference,
          });
        }

        const event = await tx.event.findUnique({
          where: { id: row.eventId },
          select: { organizerId: true },
        });

        // Reported to the admin: a payout that already went out is reversed
        // below, best effort (a failed reversal is logged, not retried).
        const paidOut = await tx.payout.findFirst({
          where: {
            sourceType:
              data.kind === "asset"
                ? "event_asset_transaction"
                : "event_service_transaction",
            sourceId: data.transactionId,
          },
          select: { id: true },
        });

        return {
          queued: refunds,
          // Who gives back what once the refund goes out (below): the Foxer
          // their price's share, the EventFoxer their commission's share.
          // FoxPassport absorbs its fee and the processing fee.
          share: (sent: Prisma.Decimal) => ({
            foxer: line ? shareOf(sent, line.price, line.lineTotal) : sent,
            foxerId: row.providerId,
            commission: line
              ? shareOf(sent, line.commission, line.lineTotal)
              : new Prisma.Decimal(0),
            bookingId: row.bookingId,
            organizerId: event?.organizerId ?? null,
          }),
          alreadyPaidOut: !!paidOut,
        };
      },
    );

    // Usually one refund. A replacement that cost more was paid by two
    // payments, and each gives back its own part.
    let sent = new Prisma.Decimal(0);
    let failure: unknown = null;
    let result: Refund | null = null;
    for (const part of queued) {
      try {
        const stripeRefund = await stripe.refunds.create({
          payment_intent: part.intent,
          amount: toStripeCents(part.amount.toNumber()),
        });
        const updated = await prisma.refund.update({
          where: { id: part.id },
          data: {
            status:
              stripeRefund.status === "succeeded" ? "succeeded" : "pending",
            providerReference: stripeRefund.id,
          },
        });
        sent = sent.add(part.amount);
        // One still on its way is the one to report.
        if (!result || updated.status === "pending") result = updated;
      } catch (err) {
        failure ??= err;
        const failed = await prisma.refund.update({
          where: { id: part.id },
          data: { status: "failed" },
        });
        // Reported over the parts that went out: it waits with the failed
        // refunds, where an admin can send it again.
        if (queued.length > 1) result = failed;
      }
    }
    if (sent.isZero() || !result) throw failure;
    await this.clawBackItemizedRefund(data, share(sent));
    return {
      ...result,
      amount: failure ? result.amount : sent,
      alreadyPaidOutWarning: alreadyPaidOut,
    };
  }

  /**
   * After an itemized refund goes out, takes back the Foxer's share from
   * their payout and the EventFoxer's commission share from theirs (#264
   * review), the same rule an Event cancellation follows. Best effort: a
   * failed reversal is logged and never fails the refund itself.
   */
  private static async clawBackItemizedRefund(
    data: { kind: "asset" | "service"; transactionId: string },
    clawBack: {
      foxer: Prisma.Decimal;
      foxerId: string;
      commission: Prisma.Decimal;
      bookingId: string | null;
      organizerId: string | null;
    } | null,
  ) {
    if (!clawBack) return;
    const { default: PayoutSvc } = await import("../payout/payout.service");
    await PayoutSvc.reversePayoutForSource(data.transactionId, clawBack.foxer, {
      providerId: clawBack.foxerId,
      sourceType:
        data.kind === "asset"
          ? PayoutSourceType.event_asset_transaction
          : PayoutSourceType.event_service_transaction,
    }).catch((e) =>
      console.error(
        `Payout reversal failed for ${data.kind} transaction ${data.transactionId}`,
        e,
      ),
    );
    if (
      clawBack.commission.greaterThan(0) &&
      clawBack.bookingId &&
      clawBack.organizerId
    ) {
      await PayoutSvc.reversePayoutForSource(
        clawBack.bookingId,
        clawBack.commission,
        {
          providerId: clawBack.organizerId,
          sourceType: PayoutSourceType.event_host_markup,
        },
      ).catch((e) =>
        console.error(
          `Commission reversal failed for booking ${clawBack.bookingId}`,
          e,
        ),
      );
    }
  }

  static async resolveAssetBookingDispute(
    id: string,
    resolution: ItemBookingStatus,
  ) {
    const booking = await AdminRepo.updateAssetBookingStatus(id, resolution);

    if (resolution === ItemBookingStatus.completed) {
      try {
        const { default: PayoutSvc } = await import("../payout/payout.service");
        await PayoutSvc.createPayoutsForAssetBooking(id);
      } catch (err) {
        console.error(`Payout failed for resolved asset booking ${id}:`, err);
      }
    }

    // Ruled for the customer: they get back everything they paid.
    if (resolution === ItemBookingStatus.cancelled) {
      const { default: AssetBookingSvc } =
        await import("../asset-booking/asset-booking.service");
      await AssetBookingSvc.refundInFull(
        booking,
        "Dispute resolved in the customer's favor",
      );
    }

    announceToAdmins("disputes");
    await this.invalidateQueues();
    announceToUser(booking.userId, "bookings");
    announceToUser(booking.asset?.ownerId, "bookings");
    return booking;
  }

  static async resolveServiceBookingDispute(
    id: string,
    resolution: ItemBookingStatus,
  ) {
    const booking = await AdminRepo.updateServiceBookingStatus(id, resolution);

    if (resolution === ItemBookingStatus.completed) {
      try {
        const { default: PayoutSvc } = await import("../payout/payout.service");
        await PayoutSvc.createPayoutsForServiceBooking(id);
      } catch (err) {
        console.error(`Payout failed for resolved service booking ${id}:`, err);
      }
    }

    // Ruled for the customer: they get back everything they paid.
    if (resolution === ItemBookingStatus.cancelled) {
      const { default: ServiceBookingSvc } =
        await import("../service-booking/service-booking.service");
      await ServiceBookingSvc.refundInFull(
        booking,
        "Dispute resolved in the customer's favor",
      );
    }

    announceToAdmins("disputes");
    await this.invalidateQueues();
    announceToUser(booking.userId, "bookings");
    announceToUser(booking.service?.ownerId, "bookings");
    return booking;
  }

  static async approveVenue(
    id: string,
    actor?: AuditActor,
    actorRole?: string,
  ) {
    const previousStatus = actor
      ? await AdminRepo.findModerationStatus("venue", id)
      : null;
    const venue = await AdminRepo.approveVenue(id);
    await recordModerationDecision(
      actor,
      actorRole,
      "venue",
      id,
      "approve",
      previousStatus,
      VenueStatus.available,
    );

    // City Builder badge (fire-and-forget)
    import("../passport/passport.service")
      .then(async ({ default: PassportSvc }) => {
        const approvedCount = await AdminRepo.countApprovedVenues(
          venue.mayorId,
        );
        if (approvedCount >= 3)
          await PassportSvc.awardBadgeByName(venue.mayorId, "City Builder");
      })
      .catch(() => {});

    await this.settled({
      ownerId: venue.mayorId,
      channel: "venues",
      entity: "venue",
      emailEntity: "venue",
      id: venue.id,
      approved: true,
    });
    return venue;
  }

  static async rejectVenue(
    id: string,
    rawReason: unknown,
    actor?: AuditActor,
    actorRole?: string,
  ) {
    const reason = requireRejectionReason(rawReason);
    const previousStatus = actor
      ? await AdminRepo.findModerationStatus("venue", id)
      : null;
    const venue = await AdminRepo.setVenueStatus(
      id,
      VenueStatus.archived,
      reason,
    );
    await recordModerationDecision(
      actor,
      actorRole,
      "venue",
      id,
      "reject",
      previousStatus,
      VenueStatus.archived,
      reason,
    );

    await this.settled({
      ownerId: venue.mayorId,
      channel: "venues",
      entity: "venue",
      emailEntity: "venue",
      id: venue.id,
      approved: false,
      reason,
    });
    return venue;
  }

  static async approveAsset(
    id: string,
    actor?: AuditActor,
    actorRole?: string,
  ) {
    const previousStatus = actor
      ? await AdminRepo.findModerationStatus("asset", id)
      : null;
    const asset = await AdminRepo.approveAsset(id);
    await recordModerationDecision(
      actor,
      actorRole,
      "asset",
      id,
      "approve",
      previousStatus,
      AssetStatus.available,
    );

    // "venues" is the channel an owner's listings screen listens on - assets,
    // services and venues all share it. Carried over rather than corrected.
    await this.settled({
      ownerId: asset.ownerId,
      channel: "venues",
      entity: "item",
      emailEntity: "asset",
      id: asset.id,
      approved: true,
    });
    return asset;
  }

  static async rejectAsset(
    id: string,
    rawReason: unknown,
    actor?: AuditActor,
    actorRole?: string,
  ) {
    const reason = requireRejectionReason(rawReason);
    const previousStatus = actor
      ? await AdminRepo.findModerationStatus("asset", id)
      : null;
    const asset = await AdminRepo.setAssetStatus(
      id,
      AssetStatus.rejected,
      reason,
    );
    await recordModerationDecision(
      actor,
      actorRole,
      "asset",
      id,
      "reject",
      previousStatus,
      AssetStatus.rejected,
      reason,
    );

    await this.settled({
      ownerId: asset.ownerId,
      channel: "venues",
      entity: "item",
      emailEntity: "asset",
      id: asset.id,
      approved: false,
      reason,
    });
    return asset;
  }

  static async approveService(
    id: string,
    actor?: AuditActor,
    actorRole?: string,
  ) {
    const previousStatus = actor
      ? await AdminRepo.findModerationStatus("service", id)
      : null;
    const service = await AdminRepo.approveService(id);
    await recordModerationDecision(
      actor,
      actorRole,
      "service",
      id,
      "approve",
      previousStatus,
      ServiceStatus.available,
    );

    await this.settled({
      ownerId: service.ownerId,
      channel: "venues",
      entity: "service",
      emailEntity: "service",
      id: service.id,
      approved: true,
    });
    return service;
  }

  static async rejectService(
    id: string,
    rawReason: unknown,
    actor?: AuditActor,
    actorRole?: string,
  ) {
    const reason = requireRejectionReason(rawReason);
    const previousStatus = actor
      ? await AdminRepo.findModerationStatus("service", id)
      : null;
    const service = await AdminRepo.setServiceStatus(
      id,
      ServiceStatus.rejected,
      reason,
    );
    await recordModerationDecision(
      actor,
      actorRole,
      "service",
      id,
      "reject",
      previousStatus,
      ServiceStatus.rejected,
      reason,
    );

    await this.settled({
      ownerId: service.ownerId,
      channel: "venues",
      entity: "service",
      emailEntity: "service",
      id: service.id,
      approved: false,
      reason,
    });
    return service;
  }

  static async approveEventTemplate(
    id: string,
    actor?: AuditActor,
    actorRole?: string,
  ) {
    // api#718: only a submitted package, and only while every required
    // Supplier still accepts (one can decline or leave after submit).
    const pkg = await EventTemplateSvc.withSuppliersWaitingOn(id);
    if (!pkg) throw new AppError("Package not found", 404, "NOT_FOUND");
    if (pkg.status !== EventTemplateStatus.pending) {
      throw new AppError(
        `Only a package sent for review can be approved; this one is ${pkg.status}.`,
        409,
        "PACKAGE_NOT_SUBMITTED",
      );
    }
    if (pkg.waitingOn.length > 0) {
      throw new AppError(
        suppliersNotReadyMessage(
          pkg.waitingOn,
          "Every required Supplier must accept before the package goes live.",
        ),
        409,
        "SUPPLIERS_NOT_READY",
      );
    }
    const location = await EventTemplateRepo.findLocation(id);
    if (!hasLocation(location.lines, location.place)) {
      throw venueRequired(
        "This package has no venue taking bookings and no place, so it can't be published.",
      );
    }
    const previousStatus = actor
      ? await AdminRepo.findModerationStatus("eventTemplate", id)
      : null;
    const template = await AdminRepo.publishEventTemplate(id);
    await recordModerationDecision(
      actor,
      actorRole,
      "eventTemplate",
      id,
      "approve",
      previousStatus,
      EventTemplateStatus.published,
    );

    await this.settled({
      ownerId: template.ownerId,
      channel: "events",
      entity: "event template",
      emailEntity: "eventTemplate",
      id: template.id,
      approved: true,
    });
    return template;
  }

  static async rejectEventTemplate(
    id: string,
    rawReason: unknown,
    actor?: AuditActor,
    actorRole?: string,
  ) {
    const reason = requireRejectionReason(rawReason);
    const previousStatus = actor
      ? await AdminRepo.findModerationStatus("eventTemplate", id)
      : null;
    const template = await AdminRepo.rejectEventTemplate(id, reason);
    await recordModerationDecision(
      actor,
      actorRole,
      "eventTemplate",
      id,
      "reject",
      previousStatus,
      EventTemplateStatus.rejected,
      reason,
    );

    await this.settled({
      ownerId: template.ownerId,
      channel: "events",
      entity: "event template",
      emailEntity: "eventTemplate",
      id: template.id,
      approved: false,
      reason,
    });
    return template;
  }

  /**
   * Through `EventRequestSvc` rather than the repository: the route is already
   * gated on `queue:decide`, and the service re-checks. Defence in depth, and
   * it keeps the dependency direction the architecture scan enforces.
   */
  static async approveEvent(
    id: string,
    adminId: string,
    systemRole: string,
    actor?: AuditActor,
  ) {
    const previousStatus = actor
      ? await AdminRepo.findModerationStatus("event", id)
      : null;
    const event = await EventRequestSvc.approveRequest(id, adminId, systemRole);
    await recordModerationDecision(
      actor,
      systemRole,
      "event",
      id,
      "approve",
      previousStatus,
      "approved",
    );

    // Make the parent template publicly discoverable (skip for template-less
    // events)
    if (
      event.templateId &&
      (await EventTemplateRepo.findLocation(event.templateId).then((l) =>
        hasLocation(l.lines, l.place),
      ))
    ) {
      await AdminRepo.setTemplatePublic(event.templateId, true);
    }

    await this.settled({
      ownerId: event.clientId,
      channel: "events",
      entity: "event",
      emailEntity: "event",
      id: event.id,
      approved: true,
    });
    return event;
  }

  static async rejectEvent(
    id: string,
    rawReason: unknown,
    adminId: string,
    systemRole: string,
    actor?: AuditActor,
  ) {
    const reason = requireRejectionReason(rawReason);
    const previousStatus = actor
      ? await AdminRepo.findModerationStatus("event", id)
      : null;
    const event = await EventRequestSvc.rejectRequest(
      id,
      reason,
      adminId,
      systemRole,
    );
    await recordModerationDecision(
      actor,
      systemRole,
      "event",
      id,
      "reject",
      previousStatus,
      "rejected",
      reason,
    );

    // Hide the template if no other approved events remain for it (skip for
    // template-less events)
    if (event.templateId) {
      const approvedCount = await AdminRepo.countApprovedEventsForTemplate(
        event.templateId,
      );
      if (approvedCount === 0) {
        await AdminRepo.setTemplatePublic(event.templateId, false);
      }
    }

    await this.settled({
      ownerId: event.clientId,
      channel: "events",
      entity: "event",
      emailEntity: "event",
      id: event.id,
      approved: false,
      reason,
    });
    return event;
  }

  static async deleteUser(
    actor: { userId: string; email: string },
    targetId: string,
    reason?: string,
  ) {
    const action = "user.delete";

    const target = await prisma.user.findUnique({
      where: { id: targetId },
      select: {
        id: true,
        email: true,
        name: true,
        username: true,
        systemRole: true,
        roleType: true,
      },
    });

    if (!target) {
      throw new AppError("User not found", 404, "target_missing");
    }

    if (target.id === actor.userId) {
      await recordAudit({
        actorId: actor.userId,
        actorEmail: actor.email,
        action,
        targetId: target.id,
        targetEmail: target.email,
        outcome: "refused",
        metadata: { reason: "self_delete" },
      });
      throw new AppError(
        "You cannot delete your own account via admin user management",
        400,
        "self_delete",
      );
    }

    if (target.systemRole === SystemRole.admin) {
      const admins = await prisma.user.count({
        where: { systemRole: SystemRole.admin },
      });
      if (admins <= 1) {
        await recordAudit({
          actorId: actor.userId,
          actorEmail: actor.email,
          action,
          targetId: target.id,
          targetEmail: target.email,
          outcome: "refused",
          metadata: { reason: "last_admin" },
        });
        throw new AppError(
          "This is the only administrator left — promote someone else first",
          400,
          "last_admin",
        );
      }
    }

    // End active appointments and teams if applicable
    // A Coordinator is a Provider now (api#527); legacy holders too.
    if (
      target.roleType.includes(RoleType.organizer) ||
      target.roleType.includes(RoleType.providerFoxer)
    ) {
      await AppointmentService.endForRevokedOrganizer(target.id, actor.userId);
    }
    await AppointmentService.endForRevokedOwner(
      target.id,
      {
        venueFoxer: target.roleType.includes(RoleType.venueFoxer),
        eventFoxer: target.roleType.includes(RoleType.eventFoxer),
      },
      actor.userId,
    );

    // Anonymised, not removed (api#684): sessions, sign-ins, personal data
    // and private documents go; bookings, payments and other people's
    // records stay. Their listings are archived.
    const deletion = await AccountDeletionSvc.anonymize(target.id);
    const sessionsRevoked = deletion.sessionsRevoked;

    // Record audit log
    await recordAudit({
      actorId: actor.userId,
      actorEmail: actor.email,
      action,
      targetId: target.id,
      targetEmail: target.email,
      outcome: "allowed",
      metadata: {
        systemRole: target.systemRole,
        roleType: target.roleType,
        sessionsRevoked,
        documentsRemoved: deletion.documentsRemoved,
        documentsLeftInStorage: deletion.documentsLeftInStorage,
        listingsArchived: deletion.listingsArchived,
        referralsVoided: deletion.referralsVoided,
        facebookDisconnected: deletion.facebookDisconnected,
        ...(reason ? { reason } : {}),
      },
    });

    // Invalidate caches and announce changes
    announceToUser(target.id, "roles");
    announceAdminQueueChanged();
    await userCache.invalidateAll();
    await this.invalidateQueues();

    return { id: target.id, email: target.email };
  }
}
