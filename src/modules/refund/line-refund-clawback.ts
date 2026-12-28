import { PayoutSourceType, type Refund, RefundStatus } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import PayoutSvc from "../payout/payout.service";
import PayoutDeductionRepo, {
  type DeductionOrder,
} from "../payout/payout-deduction.repository";

/**
 * Once an admin's refund of one Event line has gone through, takes the Foxer's
 * share back from their payout and the Event Foxer's commission share from
 * theirs, the same rule an Event cancellation follows (#264, api#924). Not
 * before: a refund still on its way can be refused, and be made again.
 *
 * Once per refund, however often its success is reported, and whether or not
 * the payouts exist yet (api#929). What fails here never fails the refund.
 */
export async function clawBackLineRefund(refund: Refund): Promise<void> {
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
  // Recorded with the claim, so neither is lost if we stop here: the sweep
  // takes off what is still open.
  const claimed = await prisma.$transaction(async (tx) => {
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
      supplierClawback: { not: null },
      clawedBackAt: null,
      OR: [
        { assetTransactionId: { not: null } },
        { serviceTransactionId: { not: null } },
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
