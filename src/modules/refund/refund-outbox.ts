import Stripe from "stripe";
import { Prisma, Refund, RefundStatus } from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";
import { STRIPE_SECRET_KEY } from "../../config";
import { DEFAULT_CURRENCY, toStripeAmount } from "../../utils/currency";
import PaymentRepo from "../payment/payment.repository";
import PayableRepo from "../payment/payable.repository";
import EventCancellationRepo from "../payment/event-cancellation.repository";
import PayoutSvc from "../payout/payout.service";
import { isPassingRefusal, isStripeRefusal } from "../../utils/stripe-errors";
import { clawBackLineRefund, clawBackMissed } from "./line-refund-clawback";
import { announceToAdmins } from "../../infrastructure/socket/invalidate";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

/**
 * Refunds that survive a crash, a timeout or Stripe being down (api#851).
 *
 * `queueRefund` records what is owed in the same transaction as the change or
 * cancellation that owes it. `sendRefund` sends it afterwards, and the sweep
 * (`jobs/refund-sweep.job.ts`) sends again whatever didn't get an answer. Only
 * a refund Stripe will never make ends as `failed`, for an admin.
 *
 * Nothing is refunded twice: one sender holds a row at a time, a repeat uses the
 * same idempotency key, and, since Stripe forgets keys after a day, a repeat
 * first looks for the refund by the row's id.
 */

/** Starts the key of a payment given back whole as soon as it landed. */
export const GIVEN_BACK_KEY = "late-payment-";

const MINUTE = 60_000;
/** A sender that died with the row lets it go after this long. */
const LEASE_MS = 10 * MINUTE;
const RETRY_CAP_MS = 6 * 60 * MINUTE;
/** A refund Stripe accepted but hasn't finished is asked about this often. */
const SETTLING_MS = 6 * 60 * MINUTE;
/** About three days of retries, then an admin looks at it. */
const MAX_REFUSALS = 18;
const BATCH = 50;

export interface RefundOrder {
  target: {
    assetBookingId?: string | null;
    serviceBookingId?: string | null;
    bookingId?: string | null;
  };
  paymentId?: string | null;
  intent: string;
  amount: Prisma.Decimal;
  /** What the payment was charged in; worked out from the booking if not given. */
  currency?: string;
  reason: string;
  editRequestId?: string;
  /**
   * The line of an Event it is for, the admin who refunded it, and what it
   * takes back from payouts once it goes through.
   */
  line?: Pick<
    Prisma.RefundUncheckedCreateInput,
    | "invoiceItemId"
    | "assetTransactionId"
    | "serviceTransactionId"
    | "initiatedByAdminId"
    | "supplierClawback"
    | "commissionClawback"
  >;
  /** The idempotency key; the row's own id when none is given. */
  sendKey?: string;
}

/** Records a refund that is owed. Call `sendRefund` once [tx] has committed. */
export async function queueRefund(
  tx: AppTransactionClient,
  order: RefundOrder,
): Promise<Refund> {
  const { bookingId, assetBookingId, serviceBookingId } = order.target;
  const booked = bookingId ?? assetBookingId ?? serviceBookingId;
  const currency =
    order.currency ??
    (booked ? await PayableRepo.chargedCurrency(booked, tx) : DEFAULT_CURRENCY);
  return tx.refund.create({
    data: {
      ...order.target,
      ...order.line,
      ...(order.paymentId && { paymentId: order.paymentId }),
      ...(order.editRequestId && { editRequestId: order.editRequestId }),
      amount: order.amount,
      reason: order.reason,
      status: RefundStatus.pending,
      providerIntent: order.intent,
      currency,
      sendKey: order.sendKey,
      nextAttemptAt: new Date(),
    },
  });
}

/**
 * A new key for a refund Stripe refused: it repeats a refusal for a key it has
 * seen. What the key starts with stays, as it says what the refund is for (a
 * cheaper Supplier swap's is found by it, api#924).
 */
export const nextSendKey = (row: Pick<Refund, "id" | "sendKey">, at: Date) =>
  `${(row.sendKey ?? `refund-${row.id}`).replace(/-r\d+$/, "")}-r${at.getTime()}`;

type StripeError = Error & { code?: string; statusCode?: number | null };

async function atStripe(row: Refund): Promise<Stripe.Refund> {
  if (row.providerReference) {
    return stripe.refunds.retrieve(row.providerReference);
  }
  if (row.attempts > 1) {
    const sent = await stripe.refunds.list({
      payment_intent: row.providerIntent!,
      limit: 100,
    });
    const mine = sent.data.find(
      (r) =>
        r.metadata?.refundId === row.id &&
        r.status !== "failed" &&
        r.status !== "canceled",
    );
    if (mine) return mine;
  }
  const made = await stripe.refunds.create(
    {
      payment_intent: row.providerIntent!,
      amount: toStripeAmount(
        row.amount.toNumber(),
        row.currency ?? DEFAULT_CURRENCY,
      ),
      metadata: { refundId: row.id },
    },
    { idempotencyKey: row.sendKey ?? `refund-${row.id}` },
  );
  // For a key it has seen Stripe repeats its first answer, so a refund that
  // failed since would still read as succeeded (api#927).
  return row.attempts > 1 ? stripe.refunds.retrieve(made.id) : made;
}

/** What follows from a refund that went through. Safe to repeat. */
async function settled(row: Refund) {
  if (row.paymentId) {
    await PaymentRepo.markRefundStatusFromRefunds(row.paymentId);
  }
  await clawBackLineRefund(row);
}

/**
 * Sends one queued refund, or asks how it is going when Stripe already has it.
 * Never throws: the row says what happened. A row another sender holds, or one
 * that isn't due, is returned as it is.
 */
export async function sendRefund(id: string): Promise<Refund> {
  const now = new Date();
  const { count } = await prisma.refund.updateMany({
    where: {
      id,
      status: RefundStatus.pending,
      providerIntent: { not: null },
      nextAttemptAt: { lte: now },
    },
    data: {
      nextAttemptAt: new Date(now.getTime() + LEASE_MS),
      attempts: { increment: 1 },
    },
  });
  const row = await prisma.refund.findUniqueOrThrow({ where: { id } });
  if (count === 0) return row;

  // A webhook may have settled it meanwhile, or an admin sent it again, so only
  // the try this call made is written.
  const write = async (data: Prisma.RefundUpdateManyMutationInput) => {
    await prisma.refund.updateMany({
      where: {
        id,
        status: RefundStatus.pending,
        attempts: row.attempts,
        sendKey: row.sendKey,
      },
      data,
    });
    return prisma.refund.findUniqueOrThrow({ where: { id } });
  };

  let sr: Stripe.Refund;
  try {
    sr = await atStripe(row);
  } catch (e) {
    const err = e as StripeError;
    const refused = isStripeRefusal(e);
    const giveUp =
      refused && (!isPassingRefusal(err) || row.attempts >= MAX_REFUSALS);
    console.error(
      `${giveUp ? "[PAYMENT-ATTENTION] " : ""}Refund ${id} ${refused ? "refused" : "unanswered"} (attempt ${row.attempts}): ${err.message}`,
    );
    const after = await write({
      lastError: err.message,
      ...(giveUp
        ? { status: RefundStatus.failed, nextAttemptAt: null }
        : {
            nextAttemptAt: new Date(
              now.getTime() +
                Math.min(5 * MINUTE * 2 ** (row.attempts - 1), RETRY_CAP_MS),
            ),
            // After no answer the key must stay: the refund may have been made.
            ...(refused && { sendKey: nextSendKey(row, now) }),
          }),
    });
    if (giveUp) {
      announceToAdmins("disputes");
      await EventCancellationRepo.refundChanged(after);
    }
    return after;
  }

  const status =
    sr.status === "succeeded"
      ? RefundStatus.succeeded
      : sr.status === "failed" || sr.status === "canceled"
        ? RefundStatus.failed
        : RefundStatus.pending;
  const after = await write({
    status,
    providerReference: sr.id,
    lastError:
      status === RefundStatus.failed ? (sr.failure_reason ?? null) : null,
    nextAttemptAt:
      status === RefundStatus.pending
        ? new Date(now.getTime() + SETTLING_MS)
        : null,
  });
  if (after.status === RefundStatus.failed) announceToAdmins("disputes");
  if (after.status !== RefundStatus.pending) {
    await EventCancellationRepo.refundChanged(after);
  }
  if (after.status === RefundStatus.succeeded) {
    await settled(after).catch((e) =>
      console.error(`Couldn't follow up refund ${id}`, e),
    );
  }
  return after;
}

/**
 * Sends each. One that couldn't be recorded (the database was away) is returned
 * as it was, still pending: the sweep finishes it.
 */
export async function sendRefunds(rows: Refund[]): Promise<Refund[]> {
  const out: Refund[] = [];
  for (const row of rows) {
    if (!row.nextAttemptAt) {
      out.push(row);
      continue;
    }
    out.push(
      await sendRefund(row.id).catch((e) => {
        console.error(`Refund ${row.id} couldn't be sent`, e);
        return row;
      }),
    );
  }
  return out;
}

/** Sends what is due: refunds nobody finished, and ones Stripe is still making. */
export async function sendDueRefunds(): Promise<number> {
  const due = await prisma.refund.findMany({
    where: {
      status: RefundStatus.pending,
      providerIntent: { not: null },
      nextAttemptAt: { lte: new Date() },
    },
    orderBy: { nextAttemptAt: "asc" },
    take: BATCH,
    select: { id: true },
  });
  for (const { id } of due) {
    await sendRefund(id).catch((e) =>
      console.error(`Refund ${id} couldn't be sent`, e),
    );
  }
  await EventCancellationRepo.finishMissed(BATCH).catch((e) =>
    console.error("Cancelled events couldn't be finished", e),
  );
  await clawBackMissed(BATCH);
  await PayoutSvc.settleOpenDeductions(BATCH);
  return due.length;
}
