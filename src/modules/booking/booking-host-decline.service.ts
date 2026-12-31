import Stripe from "stripe";
import { Refund, RefundStatus } from "@prisma/client";
import { AppError, notFound } from "../../utils/errors";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { bookingLink } from "../../utils/notification-links";
import { STRIPE_SECRET_KEY } from "../../config";
import BookingRepo from "./booking.repository";
import { tellGuestsCancelled } from "./booking-guest-notice";
import PaymentRepo from "../payment/payment.repository";
import RefundSvc from "../refund/refund.service";
import { queueRefund, sendRefunds } from "../refund/refund-outbox";
import { voidOpenChanges } from "../booking-edit-request/open-changes";
import EventRequestSvc from "../event-request/event-request.service";
import PromotionSvc from "../promotion/promotion.service";
import NotificationService from "../notifications/user-notification.service";
import { recordChangeBy } from "../audit/audit.service";
import { RESERVING_TRANSACTION_STATUSES } from "../availability/availability.types";
import { DeclineAfterPaymentError } from "../transaction-status/transaction-status.types";

/** Why the host cannot run the event. A fixed set, never free text. */
export type HostDeclineCause = "busy" | "other";

/**
 * The Event Foxer (the event's host) leaves a booking they cannot attend, for
 * example because they are booked on another event at the same time (ADR
 * 0011). Allowed only while the booking is unpaid: nothing has been charged,
 * so nothing is refunded. After payment the host leaves only through the
 * cancellation and refund policy.
 *
 * It ends the booking, frees every Supplier it had reserved, and tells the
 * citizen, each Supplier and everyone on the guest list.
 */
export default class BookingHostDeclineSvc {
  static async decline(
    bookingId: string,
    hostId: string,
    cause: HostDeclineCause = "other",
  ) {
    const booking = await BookingRepo.findById(bookingId);
    if (!booking) throw notFound("Booking");
    if (booking.event?.organizerId !== hostId) {
      throw new AppError("Only the event's host can decline it", 403);
    }
    if (booking.status === "cancelled") {
      throw new AppError("Booking is already cancelled", 409);
    }
    // `pending` is an unpaid booking; anything else is past that.
    if (booking.status !== "pending") throw new DeclineAfterPaymentError();

    const open = await this.cancelPendingIntents(bookingId);

    // The Suppliers to tell, read before their lines are cancelled.
    const live = {
      bookingId,
      status: { in: [...RESERVING_TRANSACTION_STATUSES] },
    };
    const [assets, services, venues] = await Promise.all([
      prisma.eventAssetTransaction.findMany({
        where: live,
        select: { providerId: true },
      }),
      prisma.eventServiceTransaction.findMany({
        where: live,
        select: { providerId: true },
      }),
      prisma.eventVenueTransaction.findMany({
        where: live,
        select: { providerId: true },
      }),
    ]);
    // Checked again once the booking is held: a payment that landed meanwhile
    // stops the decline (api#953).
    if (!(await BookingRepo.cancelUnpaid(bookingId))) {
      const now = await BookingRepo.findById(bookingId);
      if (now?.status === "cancelled") {
        throw new AppError("Booking is already cancelled", 409);
      }
      throw new DeclineAfterPaymentError();
    }
    for (const id of open) await BookingRepo.markPaymentCancelled(id);

    const updated = await BookingRepo.cancel(bookingId);
    await EventRequestSvc.syncStatusFromBookings(booking.eventId);

    // Best effort from here: the decline has committed.
    PromotionSvc.releaseRedemption({ eventId: booking.eventId }).catch((e) =>
      console.error(`Voucher release failed for event ${booking.eventId}`, e),
    );
    if (booking.event?.templateId) {
      await recordChangeBy(
        hostId,
        "booking.host_declined",
        booking.event.templateId,
        { bookingId, cause },
      ).catch((e) => console.error("Host decline record failed", e));
    }
    await this.notify(
      booking,
      cause,
      [...assets, ...services, ...venues].map((r) => r.providerId),
    ).catch((e) =>
      console.error(`Host decline notifications failed for ${bookingId}`, e),
    );

    return updated;
  }

  /**
   * Ends a booking the host turned down and gives back everything still held
   * for it, whatever its cancellation policy says. The cancellation and what
   * is owed are saved together, with [alongside], and Stripe is asked
   * afterwards: if it doesn't answer, the refund sweep sends it. Returns the
   * refunds, or null when the booking had already ended.
   */
  static async endWithFullRefund(
    bookingId: string,
    reason: string,
    alongside: (tx: AppTransactionClient) => Promise<void>,
  ): Promise<Refund[] | null> {
    const open = await this.cancelPendingIntents(bookingId);
    const owed: Refund[] = [];
    const ended = await BookingRepo.claimPaidCancellation(
      bookingId,
      async (tx) => {
        const paid = (
          await PaymentRepo.getBookingPayments(bookingId, undefined, tx)
        ).filter((p) => RefundSvc.isRefundable(p));
        const ids = paid.map((p) => p.id);
        // An admin's refund at the same moment is counted here, or counts this.
        await PaymentRepo.lockPayments(ids, tx);
        const refunded = await RefundSvc.refundedByPayment(ids, tx);
        for (const payment of paid) {
          const amount = payment.amount.sub(refunded.get(payment.id) ?? 0);
          if (amount.lte(0)) continue;
          const intent = payment.providerReference;
          owed.push(
            intent?.startsWith("pi_")
              ? await queueRefund(tx, {
                  target: { bookingId },
                  paymentId: payment.id,
                  intent,
                  amount,
                  reason,
                  // One cancellation refunds a payment once (api#670).
                  sendKey: `booking-cancel-${bookingId}-${payment.id}`,
                })
              : // Not paid through Stripe: what is owed stays on record.
                await tx.refund.create({
                  data: {
                    bookingId,
                    paymentId: payment.id,
                    amount,
                    reason,
                    status: RefundStatus.pending,
                  },
                }),
          );
        }
        await alongside(tx);
      },
    );
    if (!ended) return null;
    for (const id of open) await BookingRepo.markPaymentCancelled(id);
    await voidOpenChanges("booking", bookingId);
    return sendRefunds(owed);
  }

  /**
   * An unpaid booking may hold an open payment intent; release it. Returns
   * the open payments, to cancel once the booking is.
   */
  private static async cancelPendingIntents(bookingId: string) {
    const open = (await PaymentRepo.getBookingPayments(bookingId)).filter(
      (p) => p.status === "pending",
    );
    const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
      apiVersion: "2025-08-27.basil",
    });
    for (const payment of open) {
      if (payment.providerReference?.startsWith("pi_")) {
        try {
          await stripe.paymentIntents.cancel(payment.providerReference);
        } catch {
          // Already settled or gone on Stripe's side; checked again under the lock.
        }
      }
    }
    return open.map((p) => p.id);
  }

  private static async notify(
    booking: {
      id: string;
      userId: string;
      startAt: Date;
      event: { name: string; organizerId: string } | null;
    },
    cause: HostDeclineCause,
    providerIds: string[],
  ) {
    const eventName = booking.event?.name ?? "your event";
    const why =
      cause === "busy" ? " (the host is busy with another event)" : "";

    await NotificationService.create({
      userId: booking.userId,
      type: "BOOKING_HOST_DECLINED",
      title: "The host can't run your event",
      message: `The host declined ${eventName}${why}. Nothing was charged.`,
      metadata: { link: bookingLink(booking.id), bookingId: booking.id },
    });

    const suppliers = new Set(providerIds);
    suppliers.delete(booking.userId);
    for (const providerId of suppliers) {
      await NotificationService.create({
        userId: providerId,
        type: "BOOKING_HOST_DECLINED",
        title: "An event you were booked for is off",
        message: `${eventName} was declined by its host, so your booking was released.`,
        metadata: { bookingId: booking.id },
      }).catch((e) =>
        console.error(`Supplier ${providerId} was not told of the decline`, e),
      );
    }

    await tellGuestsCancelled(booking.id, eventName, booking.startAt);
  }
}
