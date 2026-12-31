import { type Payout, PayoutSourceType, RefundStatus } from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

export type ReviewDecision =
  "line" | "booking" | "platform" | "all_refunded" | "rejected";

/** Refunds made in Stripe's dashboard that nobody assigned yet (api#938). */
export default class RefundReviewRepo {
  static async open(
    data: { refundId: string; bookingIds: string[]; sourceId?: string },
    tx: AppTransactionClient,
  ): Promise<void> {
    await tx.refundReview.create({ data });
  }

  /** False when it was closed already. */
  static async close(
    where: { refundId: string } | { bookingIds: { hasSome: string[] } },
    data: { decision: ReviewDecision; closedById?: string; lineId?: string },
    tx: AppTransactionClient,
  ): Promise<boolean> {
    const { count } = await tx.refundReview.updateMany({
      where: { ...where, closedAt: null },
      data: { ...data, closedAt: new Date() },
    });
    return count > 0;
  }

  /** Whether an unassigned refund may be for this payout, so it must wait. */
  static async blocks(
    payout: Pick<Payout, "sourceType" | "sourceId">,
  ): Promise<boolean> {
    const open = await prisma.refundReview.findMany({
      where: { closedAt: null, refund: { status: RefundStatus.succeeded } },
      select: { bookingIds: true, sourceId: true },
    });
    if (open.length === 0) return false;
    if (payout.sourceType === PayoutSourceType.sponsorship) {
      return open.some((r) => r.sourceId === payout.sourceId);
    }
    const bookingId = await this.bookingOf(payout);
    return !!bookingId && open.some((r) => r.bookingIds.includes(bookingId));
  }

  /** The Event booking a payout is for; null for a gear or service booking. */
  private static async bookingOf({
    sourceType,
    sourceId,
  }: Pick<Payout, "sourceType" | "sourceId">): Promise<string | null> {
    const line = { where: { id: sourceId }, select: { bookingId: true } };
    switch (sourceType) {
      case PayoutSourceType.event_asset_transaction:
        return (
          (await prisma.eventAssetTransaction.findUnique(line))?.bookingId ??
          null
        );
      case PayoutSourceType.event_service_transaction:
        return (
          (await prisma.eventServiceTransaction.findUnique(line))?.bookingId ??
          null
        );
      default:
        // An investor's is on a venue line, or on the booking itself.
        return (
          (await prisma.eventVenueTransaction.findUnique(line))?.bookingId ??
          sourceId
        );
    }
  }
}
