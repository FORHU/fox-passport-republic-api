import { createHash } from "crypto";
import { Prisma, type Refund, RefundStatus } from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import { AppError, conflict, notFound } from "../../utils/errors";
import {
  announceToAdmins,
  announceToUser,
} from "../../infrastructure/socket/invalidate";
import { recordAudit, type AuditActor } from "../audit/audit.service";
import PayableRepo from "../payment/payable.repository";
import PaymentRepo from "../payment/payment.repository";
import { appliedSwaps, spreadRefund } from "../payment/replaced-lines";
import PayoutSvc from "../payout/payout.service";
import { queueRefund, sendRefunds } from "./refund-outbox";
import RefundSvc from "./refund.service";
import {
  isLine,
  paidForLine,
  type RefundTarget,
  targetColumns,
} from "./refund-share";

export interface BookingRefundOrder {
  bookingId: string;
  amount: Prisma.Decimal;
  reason: string;
  to: RefundTarget;
  idempotencyKey: string;
}

const total = (rows: { amount: Prisma.Decimal }[]) =>
  rows.reduce((s, r) => s.add(r.amount), new Prisma.Decimal(0));

const isFor = (r: Refund, to: RefundTarget) =>
  r.refundFor === to.kind &&
  (to.kind !== "line" ||
    (r.assetTransactionId ?? r.serviceTransactionId ?? r.venueTransactionId) ===
      to.lineId);

/**
 * An admin's refund of an event or venue booking (api#939), sent by Stripe: of
 * all of it, of one item, or borne by FoxPassport. The payouts are taken down
 * once it goes through (`clawBackLineRefund`), whether they were sent or not.
 */
export default class BookingRefundSvc {
  static async refund(order: BookingRefundOrder, actor: AuditActor) {
    const audit = (
      outcome: "allowed" | "refused",
      metadata: Record<string, unknown> = {},
    ) =>
      recordAudit({
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "refund.booking",
        targetId: order.bookingId,
        outcome,
        metadata: {
          ...order.to,
          amount: order.amount.toFixed(2),
          reason: order.reason,
          ...metadata,
        },
      });
    let queued: Refund[];
    try {
      queued = await this.queue(order, actor);
    } catch (e) {
      await audit("refused", { refusedBecause: (e as Error).message });
      throw e;
    }
    await audit("allowed", { refundIds: queued.map((r) => r.id) });

    // One Stripe didn't answer stays pending and is sent again by the sweep.
    const refunds = await sendRefunds(queued);
    const booking = await prisma.booking.findUnique({
      where: { id: order.bookingId },
      select: { userId: true },
    });
    announceToAdmins("disputes");
    announceToUser(booking?.userId, "bookings");
    const failed = refunds.filter((r) => r.status === RefundStatus.failed);
    if (failed.length === refunds.length) {
      throw new AppError(
        `Stripe refused this refund${failed[0]?.lastError ? `: ${failed[0].lastError}` : ""}. It waits with the failed refunds, where it can be sent again or rejected`,
        502,
        "REFUND_REFUSED",
      );
    }
    return {
      refunds,
      sent: total(refunds).sub(total(failed)).toNumber(),
      failed: total(failed).toNumber(),
    };
  }

  private static async queue(
    { bookingId, amount, reason, to, idempotencyKey }: BookingRefundOrder,
    actor: AuditActor,
  ): Promise<Refund[]> {
    // On the refunds themselves, so the same request finds them again.
    const request = `admin-booking-refund-${createHash("sha256")
      .update(`${actor.userId}:${idempotencyKey}`)
      .digest("hex")
      .slice(0, 40)}-`;
    return prisma.$transaction(
      async (tx) => {
        // In the order every refund takes them (api#930).
        await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
        const again = await tx.refund.findMany({
          where: { sendKey: { startsWith: request } },
          orderBy: { createdAt: "asc" },
        });
        if (again.length > 0) {
          if (
            again.some((r) => r.bookingId !== bookingId) ||
            !total(again).eq(amount) ||
            again.some((r) => !isFor(r, to))
          ) {
            throw conflict(
              "This Idempotency-Key was used for another refund",
              "IDEMPOTENCY_KEY_REUSED",
            );
          }
          return again;
        }
        if (
          !(await tx.booking.findUnique({
            where: { id: bookingId },
            select: { id: true },
          }))
        ) {
          throw notFound("Booking");
        }

        const found = await PayableRepo.refundablePayments([bookingId], tx);
        await PaymentRepo.lockPayments(
          found.map((p) => p.id),
          tx,
        );
        // As they are now that they are held.
        const payments = (
          await PayableRepo.refundablePayments([bookingId], tx)
        ).filter((p) => p.providerReference?.startsWith("pi_"));
        if (payments.length === 0) {
          throw conflict(
            "Nothing paid through Stripe is left on this booking",
            "NOTHING_TO_REFUND",
          );
        }
        await this.refuseWhileOwed(
          payments.map((p) => p.id),
          tx,
        );
        if (to.kind === "booking") {
          await this.refuseSharedPayment(
            bookingId,
            payments.flatMap((p) => p.invoiceId ?? []),
            tx,
          );
        }

        const { dues, charged } = await PayoutSvc.duesForBookings(
          [bookingId],
          tx,
        );
        const refunded = await RefundSvc.refundedByPayment(
          payments.map((p) => p.id),
          tx,
        );
        let most = payments.reduce(
          (s, p) => s.add(p.amount).sub(refunded.get(p.id) ?? 0),
          new Prisma.Decimal(0),
        );
        if (to.kind === "line") {
          const due = dues.find((d) => isLine(d) && d.sourceId === to.lineId);
          if (!due) throw notFound("Booking item");
          most = Prisma.Decimal.min(
            most,
            paidForLine(due, charged).sub(
              await this.givenOf(to.lineId, bookingId, tx),
            ),
          );
        }
        most = Prisma.Decimal.max(0, most);
        if (amount.gt(most)) {
          throw new AppError(
            `At most ${most.toFixed(2)} can still be refunded`,
            400,
            "REFUND_MORE_THAN_LEFT",
          );
        }

        const { parts } = spreadRefund(amount, payments, refunded);
        const line = {
          ...targetColumns(to, dues),
          initiatedByAdminId: actor.userId,
        };
        const rows: Refund[] = [];
        for (const part of parts) {
          rows.push(
            await queueRefund(tx, {
              target: { bookingId },
              paymentId: part.from.id,
              intent: part.from.providerReference!,
              amount: part.amount,
              reason,
              sendKey: `${request}${part.from.id}`,
              line,
            }),
          );
        }
        return rows;
      },
      { timeout: 30_000 },
    );
  }

  /** Sent again as well as refunded anew, the money could go back twice. */
  private static async refuseWhileOwed(
    paymentIds: string[],
    tx: AppTransactionClient,
  ) {
    const owed = await tx.refund.findMany({
      where: { paymentId: { in: paymentIds }, status: RefundStatus.failed },
      select: { amount: true },
    });
    if (owed.length === 0) return;
    throw conflict(
      `${total(owed).toFixed(2)} of this booking failed before and is still owed. Approve it to send it again, or reject it, before refunding more`,
      "REFUND_FAILED_BEFORE",
    );
  }

  /** One payment can be for several bookings, and "all of it" is then unclear. */
  private static async refuseSharedPayment(
    bookingId: string,
    invoiceIds: string[],
    tx: AppTransactionClient,
  ) {
    const items = await tx.invoiceItem.findMany({
      where: { invoiceId: { in: invoiceIds } },
      select: { sourceId: true },
    });
    const id = { in: items.map((i) => i.sourceId) };
    const lines = {
      where: { id, bookingId: { not: bookingId } },
      select: { id: true },
    };
    const others = await Promise.all([
      tx.eventAssetTransaction.findFirst(lines),
      tx.eventServiceTransaction.findFirst(lines),
      tx.eventVenueTransaction.findFirst(lines),
      tx.booking.findFirst({
        where: { AND: [{ id }, { id: { not: bookingId } }] },
        select: { id: true },
      }),
    ]);
    if (others.some(Boolean)) {
      throw conflict(
        "This payment is for more than one booking. Refund the items one by one",
        "PAYMENT_OF_SEVERAL_BOOKINGS",
      );
    }
  }

  /** What went back, or is owed, of one line and the ones it replaced. */
  private static async givenOf(
    lineId: string,
    bookingId: string,
    tx: AppTransactionClient,
  ) {
    const { eventId } = await tx.booking.findUniqueOrThrow({
      where: { id: bookingId },
      select: { eventId: true },
    });
    const swaps = await appliedSwaps(eventId, undefined, tx);
    const ids = [lineId];
    for (
      let s = swaps.get(lineId);
      s && !ids.includes(s.from);
      s = swaps.get(s.from)
    ) {
      ids.push(s.from);
    }
    const id = { in: ids };
    return total(
      await tx.refund.findMany({
        where: {
          OR: [
            { invoiceItem: { sourceId: id } },
            { assetTransactionId: id },
            { serviceTransactionId: id },
            { venueTransactionId: id },
          ],
        },
        select: { amount: true },
      }),
    );
  }
}
