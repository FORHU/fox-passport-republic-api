import Stripe from "stripe";
import { PaymentStatus, Prisma, Refund, RefundStatus } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { STRIPE_SECRET_KEY } from "../../config";
import { toStripeAmount, DEFAULT_CURRENCY } from "../../utils/currency";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

/** A gear or service booking's refund; `amount` is all of it, however many payments it came from. */
export type ItemRefund = Refund;

/** A payment that money can still go back to. */
export interface RefundablePayment {
  /** The Payment row, or null when the booking only names its PaymentIntent. */
  id: string | null;
  intent: string;
  amount: Prisma.Decimal;
}

export interface RefundPart {
  paymentId: string | null;
  intent: string;
  amount: Prisma.Decimal;
}

const ZERO = new Prisma.Decimal(0);

/**
 * Splits [amount] over a booking's payments, newest first, never more than is
 * left on each: a booking whose change was paid for on its own has two, and
 * Stripe refuses a refund larger than the charge (api#851). Anything left over
 * stays on the oldest payment, so Stripe refuses it and an admin sees it.
 */
export function splitRefund(
  payments: RefundablePayment[],
  refunded: Map<string | null, Prisma.Decimal>,
  amount: Prisma.Decimal,
): RefundPart[] {
  const parts: RefundPart[] = [];
  let left = amount;
  payments.forEach((p, i) => {
    const room = p.amount.minus(refunded.get(p.id) ?? 0);
    const last = i === payments.length - 1;
    const part = last
      ? left
      : Prisma.Decimal.max(0, Prisma.Decimal.min(room, left));
    if (part.lte(0)) return;
    parts.push({ paymentId: p.id, intent: p.intent, amount: part });
    left = left.minus(part);
  });
  return parts;
}

type ItemKind = "asset" | "service";
const itemKey = (kind: ItemKind, id: string) =>
  kind === "asset" ? { assetBookingId: id } : { serviceBookingId: id };

/** What already went back, by payment. Rows that name none belong to the first payment. */
export async function refundedOn(
  where: Prisma.RefundWhereInput,
  firstPaymentId: string | null,
): Promise<Map<string | null, Prisma.Decimal>> {
  const rows = await prisma.refund.findMany({
    where: {
      ...where,
      status: { in: [RefundStatus.succeeded, RefundStatus.pending] },
    },
    select: { paymentId: true, amount: true },
  });
  const out = new Map<string | null, Prisma.Decimal>();
  for (const r of rows) {
    const key = r.paymentId ?? firstPaymentId;
    out.set(key, (out.get(key) ?? ZERO).plus(r.amount));
  }
  return out;
}

/** A gear or service booking's payments, newest first; the booking's own is last. */
export async function itemPayments(
  kind: ItemKind,
  booking: {
    id: string;
    paymentTransactionId: string | null;
    totalAmount: Prisma.Decimal;
  },
): Promise<RefundablePayment[]> {
  const rows = await prisma.payment.findMany({
    where: {
      ...itemKey(kind, booking.id),
      status: { in: [PaymentStatus.paid, PaymentStatus.partially_refunded] },
      providerReference: { startsWith: "pi_" },
    },
    orderBy: { paidAt: "desc" },
    select: { id: true, amount: true, providerReference: true },
  });
  const own = booking.paymentTransactionId;
  const additions = rows
    .filter((r) => r.providerReference !== own)
    .map((r) => ({
      id: r.id as string | null,
      intent: r.providerReference!,
      amount: r.amount,
    }));
  if (!own?.startsWith("pi_")) return additions;
  const ownRow = rows.find((r) => r.providerReference === own);
  return [
    ...additions,
    {
      id: ownRow?.id ?? null,
      intent: own,
      amount: ownRow?.amount ?? booking.totalAmount,
    },
  ];
}

const statusOf = (sr: Stripe.Refund) =>
  sr.status === "succeeded"
    ? RefundStatus.succeeded
    : sr.status === "failed"
      ? RefundStatus.failed
      : RefundStatus.pending;

/**
 * Refunds a cancelled gear or service booking and records it. A part Stripe
 * refuses is recorded as failed for the admin refunds queue, never thrown. Null
 * when no Stripe payment holds money for it.
 */
export async function refundItemBooking(
  kind: ItemKind,
  booking: {
    id: string;
    paymentTransactionId: string | null;
    totalAmount: Prisma.Decimal;
  },
  opts: {
    amount: Prisma.Decimal;
    reason: string;
    failedReason?: (message: string) => string;
  },
): Promise<ItemRefund | null> {
  const key = itemKey(kind, booking.id);
  const payments = await itemPayments(kind, booking);
  if (payments.length === 0) return null;
  if (opts.amount.lte(0)) {
    return prisma.refund.create({
      data: {
        ...key,
        amount: 0,
        providerReference: null,
        status: RefundStatus.succeeded,
        reason: opts.reason,
      },
    });
  }

  // One payment is refunded as it always was, on the booking alone.
  const several = payments.length > 1;
  const parts = several
    ? splitRefund(
        payments,
        await refundedOn(key, payments[payments.length - 1].id),
        opts.amount,
      )
    : [
        {
          paymentId: null,
          intent: payments[0].intent,
          amount: opts.amount,
        },
      ];

  const refunds: Refund[] = [];
  for (const part of parts) {
    let reference: string | null = null;
    let status: RefundStatus = RefundStatus.failed;
    let reason = opts.reason;
    try {
      const sr = await stripe.refunds.create({
        payment_intent: part.intent,
        amount: toStripeAmount(part.amount.toNumber(), DEFAULT_CURRENCY),
      });
      reference = sr.id;
      status = statusOf(sr);
    } catch (e: unknown) {
      const message = (e as Error).message;
      console.error(`Refund failed for ${kind} booking ${booking.id}`, e);
      reason = opts.failedReason?.(message) ?? opts.reason;
    }
    refunds.push(
      await prisma.refund.create({
        data: {
          ...key,
          ...(part.paymentId && { paymentId: part.paymentId }),
          amount: part.amount,
          providerReference: reference,
          status,
          reason,
        },
      }),
    );
  }
  const failed = refunds.find((r) => r.status === RefundStatus.failed);
  return { ...(failed ?? refunds[0]), amount: opts.amount };
}

/**
 * Gives back [amount] for a change that makes a booking smaller. Throws when
 * Stripe refuses, so the change is not applied; trying again reuses what
 * already went out, by the change's own key.
 */
export async function refundBookingChange(input: {
  target: Prisma.RefundWhereInput & {
    assetBookingId?: string;
    serviceBookingId?: string;
    bookingId?: string;
  };
  payments: RefundablePayment[];
  editRequestId: string;
  amount: Prisma.Decimal;
  currency: string;
  reason: string;
}): Promise<string | null> {
  const { target, payments, editRequestId } = input;
  if (input.amount.lte(0) || payments.length === 0) return null;
  const refunded = await refundedOn(
    {
      ...target,
      OR: [{ editRequestId: null }, { editRequestId: { not: editRequestId } }],
    },
    payments[payments.length - 1].id,
  );
  const parts = splitRefund(payments, refunded, input.amount);
  let first: string | null = null;
  for (const [i, part] of parts.entries()) {
    const sr = await stripe.refunds.create(
      {
        payment_intent: part.intent,
        amount: toStripeAmount(part.amount.toNumber(), input.currency),
      },
      {
        idempotencyKey: `booking-edit-refund-${editRequestId}${i ? `-${i}` : ""}`,
      },
    );
    first ??= sr.id;
    // A claim released after the refund went out is retried with the same
    // Stripe refund: it gets one row.
    const known = await prisma.refund.findFirst({
      where: { providerReference: sr.id },
      select: { id: true },
    });
    if (known) continue;
    await prisma.refund.create({
      data: {
        assetBookingId: target.assetBookingId,
        serviceBookingId: target.serviceBookingId,
        bookingId: target.bookingId,
        ...(part.paymentId && { paymentId: part.paymentId }),
        editRequestId,
        amount: part.amount,
        providerReference: sr.id,
        status: statusOf(sr),
        reason: input.reason,
      },
    });
  }
  return first;
}
