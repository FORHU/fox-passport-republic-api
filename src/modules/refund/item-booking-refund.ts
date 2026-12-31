import { PaymentStatus, Prisma, Refund, RefundStatus } from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import {
  GIVEN_BACK_KEY,
  queueRefund,
  sendRefunds,
  type RefundOrder,
} from "./refund-outbox";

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

/**
 * What already went back or is still owed, by payment: a failed refund waits to
 * be sent again, so its money is spoken for. Rows that name no payment belong to
 * the first one.
 */
export async function refundedOn(
  where: Prisma.RefundWhereInput,
  firstPaymentId: string | null,
  db: AppTransactionClient = prisma,
): Promise<Map<string | null, Prisma.Decimal>> {
  const rows = await db.refund.findMany({
    where,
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
  db: AppTransactionClient = prisma,
): Promise<RefundablePayment[]> {
  const rows = await db.payment.findMany({
    where: {
      ...itemKey(kind, booking.id),
      status: { in: [PaymentStatus.paid, PaymentStatus.partially_refunded] },
      providerReference: { startsWith: "pi_" },
      // A second payment is already on its way back, all of it.
      refunds: { none: { sendKey: { startsWith: GIVEN_BACK_KEY } } },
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

interface CancelledItem {
  id: string;
  paymentTransactionId: string | null;
  totalAmount: Prisma.Decimal;
}
interface ItemRefundOrder {
  amount: Prisma.Decimal;
  reason: string;
}

/**
 * Records what a gear or service booking gets back, one row per payment it comes
 * from. Nothing when no Stripe payment holds money for it.
 */
async function queueItemRefund(
  tx: AppTransactionClient,
  kind: ItemKind,
  booking: CancelledItem,
  { amount: owed, reason }: ItemRefundOrder,
): Promise<Refund[]> {
  const target = itemKey(kind, booking.id);
  const payments = await itemPayments(kind, booking, tx);
  if (payments.length === 0) return [];
  // An admin may have given some back in Stripe's dashboard already (api#938).
  const outside = await tx.refund.count({
    where: { ...target, external: true, status: RefundStatus.succeeded },
  });
  const amount = outside
    ? Prisma.Decimal.max(
        0,
        Prisma.Decimal.min(
          owed,
          [...(await refundedOn(target, null, tx)).values()].reduce(
            (left, given) => left.minus(given),
            payments.reduce((sum, p) => sum.plus(p.amount), ZERO),
          ),
        ),
      )
    : owed;
  if (amount.lte(0)) {
    return [
      await tx.refund.create({
        data: {
          ...target,
          amount: 0,
          providerReference: null,
          status: RefundStatus.succeeded,
          reason,
        },
      }),
    ];
  }
  // One payment is refunded as it always was, on the booking alone.
  const parts =
    payments.length > 1
      ? splitRefund(
          payments,
          await refundedOn(target, payments[payments.length - 1].id, tx),
          amount,
        )
      : [{ paymentId: null, intent: payments[0].intent, amount }];
  const rows: Refund[] = [];
  for (const part of parts) {
    rows.push(await queueRefund(tx, { target, ...part, reason }));
  }
  return rows;
}

async function sendItemRefund(
  queued: Refund[],
  amount: Prisma.Decimal,
): Promise<ItemRefund | null> {
  if (queued.length === 0) return null;
  const rows = await sendRefunds(queued);
  const failed = rows.find((r) => r.status === RefundStatus.failed);
  return {
    ...(failed ?? rows[0]),
    amount: Prisma.Decimal.max(0, amount),
  };
}

/**
 * Refunds a gear or service booking that is already cancelled. A refund Stripe
 * can't make right now is sent again by the sweep, never thrown. Null when no
 * Stripe payment holds money for it.
 */
export async function refundItemBooking(
  kind: ItemKind,
  booking: CancelledItem,
  order: ItemRefundOrder,
): Promise<ItemRefund | null> {
  const queued = await prisma.$transaction((tx) =>
    queueItemRefund(tx, kind, booking, order),
  );
  return sendItemRefund(queued, order.amount);
}

/**
 * Cancels a gear or service booking and records its refund in one transaction,
 * then sends the refund. [cancel] takes the booking (null when something else
 * closed it first); its row lock makes a change being applied at the same moment
 * finish or fail before the refund is worked out, so [order] prices what is
 * really booked.
 */
export async function cancelItemBooking<
  T extends CancelledItem & { paymentStatus: PaymentStatus },
>(
  kind: ItemKind,
  cancel: (tx: AppTransactionClient) => Promise<T | null>,
  order: (booking: T, tx: AppTransactionClient) => Promise<ItemRefundOrder>,
): Promise<{ booking: T; refund: ItemRefund | null } | null> {
  const done = await prisma.$transaction(async (tx) => {
    const booking = await cancel(tx);
    if (!booking) return null;
    if (booking.paymentStatus !== PaymentStatus.paid) {
      return { booking, amount: ZERO, queued: [] };
    }
    const owed = await order(booking, tx);
    return {
      booking,
      amount: owed.amount,
      queued: await queueItemRefund(tx, kind, booking, owed),
    };
  });
  if (!done) return null;
  return {
    booking: done.booking,
    refund: await sendItemRefund(done.queued, done.amount),
  };
}

/**
 * Records what a change that makes a booking smaller gives back, in the
 * transaction that applies it. Call `sendRefunds` once that has committed.
 */
export async function queueChangeRefund(
  tx: AppTransactionClient,
  input: {
    target: RefundOrder["target"] & Prisma.RefundWhereInput;
    payments: RefundablePayment[];
    editRequestId: string;
    amount: Prisma.Decimal;
    currency: string;
    reason: string;
  },
): Promise<Refund[]> {
  const { target, payments, editRequestId, amount, currency, reason } = input;
  if (amount.lte(0)) return [];
  if (payments.length === 0) {
    // No Stripe payment holds this money, so Stripe can't send it back. The row
    // keeps what is owed on record, with the failed refunds.
    return [
      await tx.refund.create({
        data: {
          ...target,
          editRequestId,
          amount,
          reason,
          status: RefundStatus.failed,
          lastError: "No Stripe payment to refund",
        } as Prisma.RefundUncheckedCreateInput,
      }),
    ];
  }
  const parts = splitRefund(
    payments,
    await refundedOn(target, payments[payments.length - 1].id, tx),
    amount,
  );
  const rows: Refund[] = [];
  for (const [i, part] of parts.entries()) {
    rows.push(
      await queueRefund(tx, {
        target,
        ...part,
        currency,
        reason,
        editRequestId,
        sendKey: `booking-edit-refund-${editRequestId}${i ? `-${i}` : ""}`,
      }),
    );
  }
  return rows;
}
