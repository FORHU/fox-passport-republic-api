import {
  AgreementDisputeStatus,
  BookingProblemStatus,
  BookingStatus,
  PayoutSourceType,
  RefundFor,
  RefundStatus,
  type Payout,
  type Prisma,
} from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { payoutEligibleAt, serviceEndsAt } from "../../utils/booking-status";

/**
 * Why a payout isn't sent yet. Payees see it, so it never says more than this.
 * - `booking_not_over`: the booking hasn't ended.
 * - `protection_period`: it has, and the customer still has time to report a
 *   problem.
 * - `booking_not_completed`: that time is over, and it waits to be completed
 *   (an event nobody was checked in to waits for an admin).
 * - `booking_disputed`: the customer reported a problem.
 * - `agreement_disputed`: the payee or FoxPassport disputes it under the payee's
 *   agreement (api#946).
 * - `payment_disputed`: their bank is taking the payment back, or has.
 * - `refund_pending`: a refund of it isn't settled.
 */
export type PayoutDelay =
  | "booking_not_over"
  | "protection_period"
  | "booking_not_completed"
  | "booking_disputed"
  | "agreement_disputed"
  | "payment_disputed"
  | "refund_pending";

export interface PayoutEligibility {
  /** When the booking's time rule lets it be paid. Null: no booking found. */
  eligibleAt: Date | null;
  /** Null when it may be sent. */
  delay: PayoutDelay | null;
}

type Source = Pick<Payout, "providerId" | "sourceType" | "sourceId"> & {
  sourceChargeId?: string | null;
};

type Paid = {
  bookingId: string;
  status: BookingStatus;
  endsAt: Date;
  customerConfirmedAt: Date | null;
  stripePaymentId: string | null;
  refunds: Prisma.RefundWhereInput[];
  payments: Prisma.PaymentWhereInput[];
};

/** The bank gave the money to FoxPassport after all, or never asked for it. */
const CHARGEBACK_OVER = ["won", "warning_closed"];
const LINE = { select: { bookingId: true } } as const;

/**
 * Whether a payout may be sent (api#984). Always worked out from the booking as
 * it is now, so a booking that was extended is never paid by its old dates.
 */
export default class PayoutEligibilityRepo {
  static async of(
    payout: Source,
    now: Date = new Date(),
  ): Promise<PayoutEligibility> {
    // Paid for on its own, not by a booking.
    if (payout.sourceType === PayoutSourceType.sponsorship) {
      return { eligibleAt: null, delay: null };
    }
    const paid = await this.paidBy(payout);
    // Its booking can't be checked, so nothing says it may be paid.
    if (!paid) return { eligibleAt: null, delay: "booking_not_completed" };

    const eligibleAt = payoutEligibleAt(paid.endsAt, paid.customerConfirmedAt);
    return { eligibleAt, delay: await this.delayOf(payout, paid, now) };
  }

  /**
   * What stops an event, venue or package booking from being paid, whatever
   * its dates and status: null when nothing does. Read before completing one
   * nobody was checked in to.
   */
  static async stopOn(bookingId: string): Promise<PayoutDelay | null> {
    const paid = await this.byEvent(bookingId, null);
    return paid && this.stopped({}, paid);
  }

  private static async delayOf(
    payout: Source,
    paid: Paid,
    now: Date,
  ): Promise<PayoutDelay | null> {
    const stop = await this.stopped(payout, paid);
    if (stop) return stop;
    if (now < paid.endsAt) return "booking_not_over";
    if (now < payoutEligibleAt(paid.endsAt, paid.customerConfirmedAt)) {
      return "protection_period";
    }
    return paid.status === BookingStatus.completed
      ? null
      : "booking_not_completed";
  }

  private static async stopped(
    payout: Partial<Source>,
    paid: Paid,
  ): Promise<PayoutDelay | null> {
    if (paid.status === BookingStatus.disputed) return "booking_disputed";
    if (await this.problemOpen(paid)) return "booking_disputed";
    if (await this.agreementDisputed(payout, paid)) return "agreement_disputed";
    if (await this.chargedBack(payout, paid)) return "payment_disputed";
    if (await this.refundOpen(paid)) return "refund_pending";
    return null;
  }

  private static async problemOpen({ bookingId }: Paid) {
    const open = await prisma.bookingProblem.count({
      where: { bookingId, status: BookingProblemStatus.open },
    });
    return open > 0;
  }

  private static async agreementDisputed(payout: Partial<Source>, paid: Paid) {
    const open = await prisma.agreementDispute.count({
      where: {
        status: AgreementDisputeStatus.open,
        foxerId: payout.providerId,
        bookingId: paid.bookingId,
      },
    });
    return open > 0;
  }

  private static async chargedBack(payout: Partial<Source>, paid: Paid) {
    const found = await prisma.paymentDispute.findFirst({
      where: {
        status: { notIn: CHARGEBACK_OVER },
        OR: [
          ...(payout.sourceChargeId
            ? [{ stripeChargeId: payout.sourceChargeId }]
            : []),
          ...(paid.stripePaymentId
            ? [{ paymentIntentId: paid.stripePaymentId }]
            : []),
          ...paid.payments.map((payment) => ({ payment })),
        ],
      },
      select: { id: true },
    });
    return !!found;
  }

  /** One FoxPassport bears itself doesn't change what anyone is paid. */
  private static async refundOpen(paid: Paid) {
    const found = await prisma.refund.findFirst({
      where: {
        status: { in: [RefundStatus.pending, RefundStatus.failed] },
        amount: { gt: 0 },
        AND: [
          { OR: paid.refunds },
          // Said apart: comparing alone leaves out those with nobody named.
          {
            OR: [
              { refundFor: null },
              { refundFor: { not: RefundFor.platform } },
            ],
          },
        ],
      },
      select: { id: true },
    });
    return !!found;
  }

  private static async paidBy({
    sourceType,
    sourceId,
  }: Source): Promise<Paid | null> {
    const line = { where: { id: sourceId }, ...LINE };
    if (sourceType === PayoutSourceType.event_asset_transaction) {
      const of = await prisma.eventAssetTransaction.findUnique(line);
      return of ? this.byEvent(of.bookingId, sourceId) : this.byAsset(sourceId);
    }
    if (sourceType === PayoutSourceType.event_service_transaction) {
      const of = await prisma.eventServiceTransaction.findUnique(line);
      return of
        ? this.byEvent(of.bookingId, sourceId)
        : this.byService(sourceId);
    }
    // An investor's is on a venue line, or on the booking itself.
    const of = await prisma.eventVenueTransaction.findUnique(line);
    return of
      ? this.byEvent(of.bookingId, sourceId)
      : this.byEvent(sourceId, null);
  }

  private static async byAsset(id: string): Promise<Paid | null> {
    const b = await prisma.assetBooking.findUnique({ where: { id } });
    return (
      b && {
        bookingId: id,
        status: b.status,
        endsAt: b.endDate,
        customerConfirmedAt: b.customerConfirmedAt,
        stripePaymentId: b.stripePaymentId,
        refunds: [{ assetBookingId: id }],
        payments: [{ assetBookingId: id }],
      }
    );
  }

  private static async byService(id: string): Promise<Paid | null> {
    const b = await prisma.serviceBooking.findUnique({
      where: { id },
      include: { sessions: { select: { endAt: true } } },
    });
    return (
      b && {
        bookingId: id,
        status: b.status,
        endsAt: serviceEndsAt(b),
        customerConfirmedAt: b.customerConfirmedAt,
        stripePaymentId: b.stripePaymentId,
        refunds: [{ serviceBookingId: id }],
        payments: [{ serviceBookingId: id }],
      }
    );
  }

  /** `lineId`: the line it pays for; null for a share of the whole booking. */
  private static async byEvent(
    id: string | null,
    lineId: string | null,
  ): Promise<Paid | null> {
    if (!id) return null;
    const lines = { select: { id: true } };
    const b = await prisma.booking.findUnique({
      where: { id },
      select: {
        status: true,
        endAt: true,
        customerConfirmedAt: true,
        stripePaymentId: true,
        assetTransactions: lines,
        serviceTransactions: lines,
        venueTransactions: lines,
      },
    });
    if (!b) return null;
    const all = [
      ...b.assetTransactions,
      ...b.serviceTransactions,
      ...b.venueTransactions,
    ].map((l) => l.id);
    // A refund of one line holds up that line, and what is shared of them all.
    const lineIds = lineId ? [lineId] : all;
    const sources = lineId ? lineIds : [...all, id];
    // The booking's own invoice can also pay a later change or replacement.
    // Include it when checking disputes for a line's payout, without changing
    // the line-scoped refund lookup above.
    const paymentSources = lineId ? [...lineIds, id] : sources;
    return {
      bookingId: id,
      status: b.status,
      endsAt: b.endAt,
      customerConfirmedAt: b.customerConfirmedAt,
      stripePaymentId: b.stripePaymentId,
      refunds: [
        { assetTransactionId: { in: lineIds } },
        { serviceTransactionId: { in: lineIds } },
        { venueTransactionId: { in: lineIds } },
        { invoiceItem: { sourceId: { in: sources } } },
        {
          bookingId: id,
          assetTransactionId: null,
          serviceTransactionId: null,
          venueTransactionId: null,
          invoiceItemId: null,
        },
      ],
      payments: [
        { invoice: { items: { some: { sourceId: { in: paymentSources } } } } },
      ],
    };
  }
}
