import {
  PayoutSourceType,
  Prisma,
  type Refund,
  RefundFor,
  RefundStatus,
} from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import PayoutSvc from "../payout/payout.service";
import PayoutDeductionRepo, {
  type DeductionOrder,
} from "../payout/payout-deduction.repository";
import { shareOut } from "./refund-share";

/**
 * What the owner of a gear or service booking gives back of a refund of it
 * (api#938): their part of what the client paid, as the fees are FoxPassport's.
 * Nothing for a change (api#851), which came off the price before the payout.
 */
async function offItemBooking(refund: Refund): Promise<DeductionOrder[]> {
  const { assetBookingId, serviceBookingId } = refund;
  const bookingId = assetBookingId ?? serviceBookingId;
  if (!bookingId || refund.editRequestId) return [];
  const due = await PayoutSvc.itemDue(
    assetBookingId ? "asset" : "service",
    bookingId,
  );
  if (!due || due.paid.lte(0)) return [];
  const { providerId, sourceType, sourceId, amount, paid } = due;
  const settledBefore = await prisma.payout.findFirst({
    where: { sourceId, sourceType, itemRefundAmount: { not: null } },
    select: { id: true },
  });
  if (settledBefore) {
    // The old rule (api#702) noted a debt on it to recover by hand; taking this
    // off as well could count the same money twice.
    console.error(
      `[PAYMENT-ATTENTION] Refund ${refund.id} is not taken off payout ${settledBefore.id}, which has an older refund to recover by hand`,
    );
    return [];
  }
  return [
    {
      key: `refund:${refund.id}:supplier`,
      refundId: refund.id,
      providerId,
      sourceType,
      sourceId,
      amount: Prisma.Decimal.min(amount, refund.amount.mul(amount).div(paid)),
    },
  ];
}

/**
 * Once a refund of a gear or service booking, or an admin's of one Event line,
 * has gone through, takes the Foxer's share back from their payout and the
 * Event Foxer's commission share from theirs, the same rule an Event
 * cancellation follows (#264, api#924). Not before: a refund still on its way
 * can be refused, and be made again.
 *
 * Once per refund, however often its success is reported, and whether or not
 * the payouts exist yet (api#929). What fails here never fails the refund.
 */
export async function clawBackLineRefund(refund: Refund): Promise<void> {
  if (refund.clawedBackAt) return;
  if (refund.assetBookingId || refund.serviceBookingId) {
    return takeOff(refund, await offItemBooking(refund));
  }
  if (refund.refundFor && refund.bookingId) return takeOffBooking(refund);
  const sourceId = refund.assetTransactionId ?? refund.serviceTransactionId;
  if (!sourceId || !refund.supplierClawback) return;
  const line = {
    where: { id: sourceId },
    select: {
      providerId: true,
      bookingId: true,
      event: { select: { organizerId: true } },
    },
  } as const;
  const row = refund.assetTransactionId
    ? await prisma.eventAssetTransaction.findUnique(line)
    : await prisma.eventServiceTransaction.findUnique(line);
  if (!row) return;
  const owed: DeductionOrder[] = [
    {
      key: `refund:${refund.id}:supplier`,
      refundId: refund.id,
      providerId: row.providerId,
      sourceType: refund.assetTransactionId
        ? PayoutSourceType.event_asset_transaction
        : PayoutSourceType.event_service_transaction,
      sourceId,
      amount: refund.supplierClawback,
    },
  ];
  if (refund.commissionClawback && row.bookingId && row.event.organizerId) {
    owed.push({
      key: `refund:${refund.id}:commission`,
      refundId: refund.id,
      providerId: row.event.organizerId,
      sourceType: PayoutSourceType.event_host_markup,
      sourceId: row.bookingId,
      amount: refund.commissionClawback,
    });
  }
  await takeOff(refund, owed);
}

/** Of an admin's refund of an event or venue booking (api#939). */
async function takeOffBooking(refund: Refund): Promise<void> {
  const bookingId = refund.bookingId!;
  const lineId =
    refund.assetTransactionId ??
    refund.serviceTransactionId ??
    refund.venueTransactionId;
  await takeOff(refund, async (tx) => {
    // One at a time, as each counts what the ones before it took.
    await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
    const { dues, charged } = await PayoutSvc.duesForBookings([bookingId], tx);
    if (refund.refundFor !== RefundFor.line) {
      return shareOut(
        refund,
        dues,
        charged,
        { kind: refund.refundFor! },
        [bookingId],
        tx,
      );
    }
    // Cancelled since, so nobody is paid for it.
    if (!lineId || !dues.some((d) => d.sourceId === lineId)) return [];
    const to = { kind: "line", lineId } as const;
    return shareOut(refund, dues, charged, to, [bookingId], tx);
  });
}

async function takeOff(
  refund: Refund,
  orders:
    | DeductionOrder[]
    | ((tx: AppTransactionClient) => Promise<DeductionOrder[]>),
): Promise<void> {
  let owed: DeductionOrder[] = [];
  // Recorded with the claim, so neither is lost if we stop here: the sweep
  // takes off what is still open.
  const claimed = await prisma.$transaction(async (tx) => {
    owed = typeof orders === "function" ? await orders(tx) : orders;
    const { count } = await tx.refund.updateMany({
      where: { id: refund.id, clawedBackAt: null },
      data: { clawedBackAt: new Date() },
    });
    if (count > 0) await PayoutDeductionRepo.record(owed, tx);
    return count > 0;
  });
  if (!claimed) return;
  for (const o of owed) {
    await PayoutSvc.settleDeductions({
      providerId: o.providerId,
      sourceType: o.sourceType,
      sourceId: o.sourceId,
    }).catch((e) =>
      console.error(`Payout deduction failed for refund ${refund.id}`, e),
    );
  }
}

/** The sweep's: refunds that went through while the database was away. */
export async function clawBackMissed(take: number): Promise<void> {
  const missed = await prisma.refund.findMany({
    where: {
      status: RefundStatus.succeeded,
      clawedBackAt: null,
      OR: [
        {
          supplierClawback: { not: null },
          OR: [
            { assetTransactionId: { not: null } },
            { serviceTransactionId: { not: null } },
          ],
        },
        { assetBookingId: { not: null } },
        { serviceBookingId: { not: null } },
        { refundFor: { not: null }, bookingId: { not: null } },
      ],
    },
    take,
  });
  for (const refund of missed) {
    await clawBackLineRefund(refund).catch((e) =>
      console.error(`Clawback failed for refund ${refund.id}`, e),
    );
  }
}
