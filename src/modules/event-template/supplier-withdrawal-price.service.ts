import { BookingStatus, Prisma, TransactionStatus } from "@prisma/client";
import { announceToUser } from "../../infrastructure/socket/invalidate";
import NotificationSvc from "../notifications/user-notification.service";
import PaymentAttemptSvc from "../payment/payment-attempt.service";
import PayableRepo from "../payment/payable.repository";
import { prisma } from "../../utils/prisma";
import { AppError, notFound } from "../../utils/errors";
import { bookingCache } from "../../utils/cache-namespaces";

export type SupplierWithdrawalPriceReview = {
  status: "pending";
  previousTotal: number;
  revisedTotal: number | null;
  currency: "PHP";
  lineIds: { assets: string[]; services: string[]; venues: string[] };
  itemName: string;
  createdAt: string;
};

const PAYMENT_STATUSES = [
  TransactionStatus.pending,
  TransactionStatus.pending_provider_confirmation,
  TransactionStatus.approved,
];

function cents(value: Prisma.Decimal | number) {
  return Math.round(Number(value) * 100);
}

function storedLineTotal(row: {
  agreedPrice: Prisma.Decimal;
  commissionAmount: Prisma.Decimal | null;
  platformFeeAmount: Prisma.Decimal | null;
  processingFeeAmount: Prisma.Decimal | null;
}): Prisma.Decimal | null {
  if (
    row.commissionAmount == null ||
    row.platformFeeAmount == null ||
    row.processingFeeAmount == null
  ) {
    return null;
  }
  return row.agreedPrice
    .plus(row.commissionAmount)
    .plus(row.platformFeeAmount)
    .plus(row.processingFeeAmount);
}

export default class SupplierWithdrawalPriceSvc {
  /** Freeze payment and capture a quote from the booking's stored price snapshots. */
  static async requireReview(input: {
    bookingId: string;
    type: "asset" | "service";
    itemId: string;
    providerId: string;
  }) {
    const flagged = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${input.bookingId} FOR UPDATE`;
      const booking = await tx.booking.findUnique({
        where: { id: input.bookingId },
        select: {
          id: true,
          userId: true,
          eventId: true,
          status: true,
          totalAmount: true,
          supplierWithdrawalPriceReview: true,
          event: { select: { name: true } },
        },
      });
      if (!booking || booking.status !== BookingStatus.pending) return null;
      if ((await PayableRepo.paidForBooking(booking.id, undefined, tx)) > 0) {
        return null;
      }

      const where = {
        bookingId: booking.id,
        providerId: input.providerId,
        included: true,
        status: { in: PAYMENT_STATUSES },
        ...(input.type === "asset"
          ? { assetId: input.itemId }
          : { serviceId: input.itemId }),
      };
      const [assets, services, venues] = await Promise.all([
        tx.eventAssetTransaction.findMany({
          where: {
            bookingId: booking.id,
            included: true,
            status: { in: PAYMENT_STATUSES },
          },
          select: {
            id: true,
            agreedPrice: true,
            commissionAmount: true,
            platformFeeAmount: true,
            processingFeeAmount: true,
          },
        }),
        tx.eventServiceTransaction.findMany({
          where: {
            bookingId: booking.id,
            included: true,
            status: { in: PAYMENT_STATUSES },
          },
          select: {
            id: true,
            agreedPrice: true,
            commissionAmount: true,
            platformFeeAmount: true,
            processingFeeAmount: true,
          },
        }),
        tx.eventVenueTransaction.findMany({
          where: {
            bookingId: booking.id,
            included: true,
            status: { in: PAYMENT_STATUSES },
          },
          select: {
            id: true,
            agreedPrice: true,
            commissionAmount: true,
            platformFeeAmount: true,
            processingFeeAmount: true,
          },
        }),
      ]);
      // Read the affected package transactions by listing and Supplier.
      const affected =
        input.type === "asset"
          ? await tx.eventAssetTransaction.findMany({
              where,
              include: { asset: { select: { name: true } } },
            })
          : await tx.eventServiceTransaction.findMany({
              where,
              include: { service: { select: { name: true } } },
            });
      if (affected.length === 0) return null;

      const allRows = [...assets, ...services, ...venues];
      const current = allRows.reduce<Prisma.Decimal | null>((sum, row) => {
        const total = storedLineTotal(row);
        return sum == null || total == null ? null : sum.plus(total);
      }, new Prisma.Decimal(0));
      const snapshotsMatch =
        current != null && cents(current) === cents(booking.totalAmount);
      const prior =
        booking.supplierWithdrawalPriceReview as SupplierWithdrawalPriceReview | null;
      const lineIds = {
        assets: [
          ...new Set([
            ...(prior?.lineIds.assets ?? []),
            ...(input.type === "asset" ? affected.map((row) => row.id) : []),
          ]),
        ],
        services: [
          ...new Set([
            ...(prior?.lineIds.services ?? []),
            ...(input.type === "service" ? affected.map((row) => row.id) : []),
          ]),
        ],
        venues: [...new Set(prior?.lineIds.venues ?? [])],
      };
      const removedIds = new Set([
        ...lineIds.assets,
        ...lineIds.services,
        ...lineIds.venues,
      ]);
      const removedRows = allRows.filter((row) => removedIds.has(row.id));
      const removedTotal = removedRows.reduce<Prisma.Decimal | null>(
        (sum, row) => {
          const total = storedLineTotal(row);
          return sum == null || total == null ? null : sum.plus(total);
        },
        new Prisma.Decimal(0),
      );
      const revisedTotal =
        snapshotsMatch && removedTotal != null
          ? Math.max(
              0,
              (cents(booking.totalAmount) - cents(removedTotal)) / 100,
            )
          : null;
      const review: SupplierWithdrawalPriceReview = {
        status: "pending",
        previousTotal: booking.totalAmount.toNumber(),
        revisedTotal,
        currency: "PHP",
        lineIds,
        itemName: prior
          ? `${prior.itemName} and another package item`
          : input.type === "asset"
            ? (("asset" in affected[0] ? affected[0].asset?.name : null) ??
              "A package item")
            : (("service" in affected[0] ? affected[0].service?.name : null) ??
              "A package item"),
        createdAt: new Date().toISOString(),
      };
      await tx.booking.update({
        where: { id: booking.id },
        data: {
          supplierWithdrawalPriceReview: review as Prisma.InputJsonValue,
        },
      });
      return { bookingId: booking.id, userId: booking.userId, review };
    });

    if (!flagged) return null;

    // A review blocks new payments. Cancel any existing attempt after that
    // block commits; if Stripe reports it already succeeded, keep the old
    // booking price and let normal settlement preserve the commitment.
    try {
      await prisma.$transaction(
        async (tx) => {
          await PayableRepo.lockForPayment(input.bookingId, tx);
          await PaymentAttemptSvc.resolveOpenAttempts(input.bookingId, tx);
        },
        { timeout: 20000 },
      );
    } catch (error) {
      console.warn(
        "Could not fully invalidate a supplier-withdrawal payment attempt",
        {
          bookingId: input.bookingId,
          error,
        },
      );
    }

    await NotificationSvc.create({
      userId: flagged.userId,
      type: "BOOKING_PRICE_REVIEW_REQUIRED",
      title: "Review your updated booking price",
      message:
        flagged.review.revisedTotal == null
          ? "A package item is no longer available. Payment is paused while we review the price for your booking."
          : `A package item is no longer available. Review the new total of PHP ${flagged.review.revisedTotal.toFixed(2)} before paying.`,
      metadata: {
        bookingId: input.bookingId,
        link: `/bookings/${input.bookingId}`,
      },
    }).catch((error) =>
      console.error("Failed to notify Citizen of a price review", error),
    );
    announceToUser(flagged.userId, "bookings");
    return flagged.review;
  }

  static async get(userId: string, bookingId: string) {
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        userId: true,
        status: true,
        supplierWithdrawalPriceReview: true,
      },
    });
    if (!booking || booking.userId !== userId) throw notFound("Booking");
    if (booking.status !== BookingStatus.pending) return null;
    return booking.supplierWithdrawalPriceReview as SupplierWithdrawalPriceReview | null;
  }

  static async accept(userId: string, bookingId: string) {
    const result = await prisma.$transaction(
      async (tx) => {
        await PayableRepo.lockForPayment(bookingId, tx);
        const booking = await tx.booking.findUnique({
          where: { id: bookingId },
          select: {
            userId: true,
            eventId: true,
            status: true,
            supplierWithdrawalPriceReview: true,
          },
        });
        if (!booking || booking.userId !== userId) throw notFound("Booking");
        const review =
          booking.supplierWithdrawalPriceReview as SupplierWithdrawalPriceReview | null;
        if (booking.status !== BookingStatus.pending || !review) {
          throw new AppError(
            "There is no supplier-withdrawal price to accept.",
            409,
            "PRICE_REVIEW_NOT_FOUND",
          );
        }
        if (review.revisedTotal == null) {
          throw new AppError(
            "We are still checking the revised price. Payment remains paused.",
            409,
            "PRICE_REVIEW_PENDING",
          );
        }
        if ((await PayableRepo.paidForBooking(bookingId, undefined, tx)) > 0) {
          throw new AppError(
            "A payment has completed. This booking keeps its original price.",
            409,
            "PRICE_REVIEW_PAYMENT_COMPLETED",
          );
        }
        await PaymentAttemptSvc.resolveOpenAttempts(bookingId, tx);

        if (review.lineIds.assets.length)
          await tx.eventAssetTransaction.updateMany({
            where: {
              bookingId,
              id: { in: review.lineIds.assets },
              included: true,
            },
            data: { included: false },
          });
        if (review.lineIds.services.length)
          await tx.eventServiceTransaction.updateMany({
            where: {
              bookingId,
              id: { in: review.lineIds.services },
              included: true,
            },
            data: { included: false },
          });
        if (review.lineIds.venues.length)
          await tx.eventVenueTransaction.updateMany({
            where: {
              bookingId,
              id: { in: review.lineIds.venues },
              included: true,
            },
            data: { included: false },
          });

        const all = await Promise.all([
          tx.eventAssetTransaction.findMany({
            where: {
              bookingId,
              included: true,
              status: { in: PAYMENT_STATUSES },
            },
            select: {
              agreedPrice: true,
              commissionAmount: true,
              platformFeeAmount: true,
              processingFeeAmount: true,
            },
          }),
          tx.eventServiceTransaction.findMany({
            where: {
              bookingId,
              included: true,
              status: { in: PAYMENT_STATUSES },
            },
            select: {
              agreedPrice: true,
              commissionAmount: true,
              platformFeeAmount: true,
              processingFeeAmount: true,
            },
          }),
          tx.eventVenueTransaction.findMany({
            where: {
              bookingId,
              included: true,
              status: { in: PAYMENT_STATUSES },
            },
            select: {
              agreedPrice: true,
              commissionAmount: true,
              platformFeeAmount: true,
              processingFeeAmount: true,
            },
          }),
        ]);
        const remaining = all.flat();
        const totals = remaining.reduce(
          (sum, row) => {
            const line = storedLineTotal(row);
            if (line == null)
              throw new AppError(
                "This booking needs a manual price review.",
                409,
                "PRICE_REVIEW_PENDING",
              );
            return {
              items: sum.items.plus(row.agreedPrice),
              commission: sum.commission.plus(row.commissionAmount!),
              platformFee: sum.platformFee.plus(row.platformFeeAmount!),
              processingFee: sum.processingFee.plus(row.processingFeeAmount!),
            };
          },
          {
            items: new Prisma.Decimal(0),
            commission: new Prisma.Decimal(0),
            platformFee: new Prisma.Decimal(0),
            processingFee: new Prisma.Decimal(0),
          },
        );
        const totalAmount = totals.items
          .plus(totals.commission)
          .plus(totals.platformFee)
          .plus(totals.processingFee);
        if (cents(totalAmount) !== cents(review.revisedTotal)) {
          throw new AppError(
            "The package price changed again. Refresh and review the latest total.",
            409,
            "PRICE_REVIEW_STALE",
          );
        }

        await tx.booking.update({
          where: { id: bookingId },
          data: {
            totalAmount,
            hostMarkup: totals.commission,
            platformFee: totals.platformFee,
            processingFee: totals.processingFee,
            supplierWithdrawalPriceReview: Prisma.DbNull,
          },
        });
        await tx.event.update({
          where: { id: booking.eventId },
          data: {
            itemsTotal: totals.items,
            hostMarkupAmount: totals.commission,
            platformFeeAmount: totals.platformFee,
            processingFeeAmount: totals.processingFee,
            totalAmount,
          },
        });

        const invoiceIds = await PayableRepo.invoiceIdsForBooking(
          bookingId,
          tx,
        );
        const bookingInvoiceItem = await tx.invoiceItem.findFirst({
          where: { sourceType: "booking", sourceId: bookingId },
          select: { invoiceId: true },
        });
        const lineInvoiceIds = invoiceIds.filter(
          (id) => id !== bookingInvoiceItem?.invoiceId,
        );
        await tx.invoice.updateMany({
          where: { id: { in: lineInvoiceIds }, status: { not: "paid" } },
          data: { status: "cancelled" },
        });
        if (bookingInvoiceItem) {
          await tx.invoice.update({
            where: { id: bookingInvoiceItem.invoiceId },
            data: {
              subtotalAmount: totalAmount,
              discountedSubtotal: totalAmount,
              grossAmount: totalAmount,
              status: "pending",
            },
          });
          await tx.payment.updateMany({
            where: {
              invoiceId: bookingInvoiceItem.invoiceId,
              status: "pending",
              method: "pending",
            },
            data: { amount: totalAmount },
          });
        }
        return {
          previousTotal: review.previousTotal,
          totalAmount: totalAmount.toNumber(),
          currency: review.currency,
        };
      },
      { timeout: 20000 },
    );
    await bookingCache.invalidateAll();
    announceToUser(userId, "bookings");
    return result;
  }
}
