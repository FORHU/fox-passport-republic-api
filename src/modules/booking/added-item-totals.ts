import { Prisma } from "@prisma/client";
import type { AppTransactionClient } from "../../utils/prisma";
import PayableRepo from "../payment/payable.repository";
import PaymentAttemptSvc from "../payment/payment-attempt.service";

type Money = Prisma.Decimal.Value | null | undefined;

/** What one line is charged for: the Supplier's price, commission and fees. */
export interface LineParts {
  agreedPrice: Prisma.Decimal.Value;
  commissionAmount?: Money;
  platformFeeAmount?: Money;
  processingFeeAmount?: Money;
}

const dec = (value: Money) => new Prisma.Decimal(value ?? 0);

/** What the customer pays for a line, everything included. */
export const lineCharge = (line: LineParts) =>
  dec(line.agreedPrice)
    .add(dec(line.commissionAmount))
    .add(dec(line.platformFeeAmount))
    .add(dec(line.processingFeeAmount));

/**
 * Puts an item added to an unpaid booking into what the booking and its Event
 * store, or takes it out again: the total the customer pays, and the parts the
 * Event Foxer's commission and the fees are read from. Without it the customer
 * paid the old total while the added Supplier was still paid out.
 *
 * The caller holds the booking's row lock. A payment opened for the old total
 * is closed at Stripe first, and refused here when it already went through.
 */
export async function moveAddedItem(
  tx: AppTransactionClient,
  booking: { id: string; eventId: string },
  line: LineParts,
  direction: "in" | "out",
): Promise<void> {
  await PaymentAttemptSvc.resolveOpenAttempts(booking.id, tx);

  const by = (amount: Prisma.Decimal) => ({
    increment: direction === "in" ? amount : amount.negated(),
  });
  const commission = by(dec(line.commissionAmount));
  const platformFee = by(dec(line.platformFeeAmount));
  const processingFee = by(dec(line.processingFeeAmount));
  const totalAmount = by(lineCharge(line));

  await tx.event.update({
    where: { id: booking.eventId },
    data: {
      itemsTotal: by(dec(line.agreedPrice)),
      hostMarkupAmount: commission,
      platformFeeAmount: platformFee,
      processingFeeAmount: processingFee,
      totalAmount,
    },
  });
  const { totalAmount: total } = await tx.booking.update({
    where: { id: booking.id },
    data: { hostMarkup: commission, platformFee, processingFee, totalAmount },
    select: { totalAmount: true },
  });
  await billNewTotal(tx, booking.id, total);
}

/**
 * The booking's own unpaid invoice asks for the new total. One made by the
 * event checkout bills the lines as they were, so it is cancelled and the next
 * checkout makes a new one.
 */
async function billNewTotal(
  tx: AppTransactionClient,
  bookingId: string,
  total: Prisma.Decimal,
) {
  const ids = await PayableRepo.invoiceIdsForBooking(bookingId, tx);
  if (ids.length === 0) return;
  const own = await tx.invoiceItem.findFirst({
    where: { sourceType: "booking", sourceId: bookingId },
    select: { invoiceId: true },
  });
  const unpaid = {
    status: {
      notIn: [
        "paid" as const,
        "partially_refunded" as const,
        "refunded" as const,
      ],
    },
  };
  await tx.invoice.updateMany({
    where: { id: { in: ids.filter((id) => id !== own?.invoiceId) }, ...unpaid },
    data: { status: "cancelled" },
  });
  if (!own) return;
  await tx.invoice.updateMany({
    where: { id: own.invoiceId, ...unpaid },
    data: {
      subtotalAmount: total,
      discountedSubtotal: total,
      grossAmount: total,
    },
  });
  await tx.payment.updateMany({
    where: { invoiceId: own.invoiceId, status: "pending", method: "pending" },
    data: { amount: total },
  });
}
