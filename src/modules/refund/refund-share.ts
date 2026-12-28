import {
  PaymentStatus,
  PayoutSourceType,
  Prisma,
  type Refund,
  RefundFor,
  RefundStatus,
} from "@prisma/client";
import { type AppTransactionClient } from "../../utils/prisma";
import { AppError, notFound } from "../../utils/errors";
import type { EventChargeLine } from "../payment/event-breakdown-snapshot";
import PayableRepo from "../payment/payable.repository";
import { swapRefundKey } from "../payment/replaced-lines";
import PayoutDeductionRepo, {
  type DeductionOrder,
} from "../payout/payout-deduction.repository";
import type { EventDue } from "../payout/payout.service";

const ZERO = new Prisma.Decimal(0);
const total = (rows: { amount: Prisma.Decimal }[]) =>
  rows.reduce((s, r) => s.add(r.amount), ZERO);

/** What an admin says a refund of an event or venue booking is for. */
export type RefundTarget =
  | { kind: "line"; lineId: string }
  /** All of the booking: everyone gives back their part of it. */
  | { kind: "booking" }
  /** Nobody gives anything back: FoxPassport bears it. */
  | { kind: "platform" };

export const isLine = (d: EventDue) =>
  d.sourceType !== PayoutSourceType.event_host_markup;

export const orderOf = (
  refund: Pick<Refund, "id">,
  to: Pick<EventDue, "providerId" | "sourceType" | "sourceId">,
  amount: Prisma.Decimal,
): DeductionOrder => ({
  key: `refund:${refund.id}:${to.sourceType}:${to.sourceId}`,
  refundId: refund.id,
  providerId: to.providerId,
  sourceType: to.sourceType,
  sourceId: to.sourceId,
  amount,
});

/** The columns that say whose a refund is, so later refunds count it. */
export function targetColumns(to: RefundTarget, dues: EventDue[]) {
  if (to.kind !== "line") return { refundFor: to.kind };
  const type = dues.find(
    (d) => isLine(d) && d.sourceId === to.lineId,
  )?.sourceType;
  return {
    refundFor: RefundFor.line,
    ...(type === PayoutSourceType.event_asset_transaction && {
      assetTransactionId: to.lineId,
    }),
    ...(type === PayoutSourceType.event_service_transaction && {
      serviceTransactionId: to.lineId,
    }),
    ...(type === PayoutSourceType.event_venue_transaction && {
      venueTransactionId: to.lineId,
    }),
  };
}

/** The most the client can get back for one line: what they paid for it. */
export const paidForLine = (
  due: EventDue,
  charged: Map<string, EventChargeLine>,
) => {
  const line = charged.get(due.sourceId);
  return line ? new Prisma.Decimal(line.lineTotal) : due.amount;
};

/** What everyone it was for gives back of [refund]. */
export async function shareOut(
  refund: Pick<Refund, "id" | "amount">,
  dues: EventDue[],
  charged: Map<string, EventChargeLine>,
  to: RefundTarget,
  bookingIds: string[],
  tx: AppTransactionClient,
): Promise<DeductionOrder[]> {
  if (to.kind === "platform") return [];
  if (to.kind === "booking") {
    return shareOfBooking(refund, dues, bookingIds, tx);
  }
  const due = dues.find((d) => isLine(d) && d.sourceId === to.lineId);
  if (!due) throw notFound("Booking item");
  const line = charged.get(to.lineId);
  const most = paidForLine(due, charged);
  if (refund.amount.gt(most)) {
    throw new AppError(
      `This refund is more than the client paid for that item (${most.toFixed(2)}). Assign it to the whole booking instead`,
      400,
      "REFUND_MORE_THAN_ITEM",
    );
  }
  if (!line) return [orderOf(refund, due, refund.amount)];
  // The same split as an admin's refund of one item: fees are FoxPassport's.
  const of = (value: number) => refund.amount.mul(value).div(line.lineTotal);
  const host = await hostOf(to.lineId, dues, tx);
  return [
    orderOf(refund, due, of(line.price)),
    ...(host ? [orderOf(refund, host, of(line.commission))] : []),
  ];
}

/**
 * Everyone gives back the same part of what they still have, so a Supplier
 * whose item was refunded before doesn't give it back twice.
 */
async function shareOfBooking(
  refund: Pick<Refund, "id" | "amount">,
  dues: EventDue[],
  bookingIds: string[],
  tx: AppTransactionClient,
): Promise<DeductionOrder[]> {
  const { price, takenOff } = await moneyOf(bookingIds, tx, refund.id);
  const left = price.sub(takenOff);
  const part = left.gt(0)
    ? Prisma.Decimal.min(1, refund.amount.div(left))
    : new Prisma.Decimal(1);
  const given = await PayoutDeductionRepo.takenBySource(
    dues.map((d) => d.sourceId),
    refund.id,
    tx,
  );
  const parts = dues.map((d) =>
    Prisma.Decimal.max(0, d.amount.sub(given.get(d.sourceId) ?? 0)).mul(part),
  );
  // Never more than the client got.
  const all = parts.reduce((s, p) => s.add(p), ZERO);
  const scale = all.gt(refund.amount) ? refund.amount.div(all) : 1;
  return dues.map((d, i) => orderOf(refund, d, parts[i].mul(scale)));
}

/** The commission of the booking a line is on. */
async function hostOf(
  lineId: string,
  dues: EventDue[],
  tx: AppTransactionClient,
): Promise<EventDue | undefined> {
  const hosts = dues.filter((d) => !isLine(d));
  if (hosts.length === 1) return hosts[0];
  const of = { where: { id: lineId }, select: { bookingId: true } };
  const row =
    (await tx.eventAssetTransaction.findUnique(of)) ??
    (await tx.eventServiceTransaction.findUnique(of)) ??
    (await tx.eventVenueTransaction.findUnique(of));
  return hosts.find((d) => d.sourceId === row?.bookingId);
}

/**
 * What was paid on these bookings, what went back of it, and their price: what
 * was paid without what a change to the booking gave back. `takenOff` is what
 * went back of the price and off payouts, without the refund [except].
 */
export async function moneyOf(
  bookingIds: string[],
  tx: AppTransactionClient,
  except?: string,
) {
  const payments = await PayableRepo.refundablePayments(bookingIds, tx, [
    PaymentStatus.refunded,
  ]);
  const refunds = await tx.refund.findMany({
    where: {
      paymentId: { in: payments.map((p) => p.id) },
      status: { not: RefundStatus.failed },
    },
    select: {
      id: true,
      amount: true,
      editRequestId: true,
      sendKey: true,
      status: true,
      clawedBackAt: true,
      refundFor: true,
      review: { select: { closedAt: true } },
    },
  });
  const ofChange = (r: (typeof refunds)[number]) =>
    !!r.editRequestId || !!r.sendKey?.startsWith(swapRefundKey(""));
  const paid = total(payments);
  return {
    paid,
    // What the client has back and FoxPassport didn't bear. One on its way may
    // still fail.
    given: total(
      refunds.filter(
        (r) =>
          r.status === RefundStatus.succeeded &&
          r.refundFor !== RefundFor.platform,
      ),
    ),
    price: paid.sub(total(refunds.filter(ofChange))),
    takenOff: total(
      refunds.filter(
        (r) =>
          r.id !== except &&
          !ofChange(r) &&
          r.status === RefundStatus.succeeded &&
          r.clawedBackAt !== null &&
          // Nobody gave anything back of one that waits to be assigned.
          (!r.review || r.review.closedAt !== null) &&
          r.refundFor !== RefundFor.platform,
      ),
    ),
  };
}
