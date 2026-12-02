import {
  BookingStatus,
  InvoiceSourceType,
  ItemBookingStatus,
  PaymentStatus,
} from "@prisma/client";
import { prisma } from "../../utils/prisma";

/**
 * A booking of any kind as its payment needs it (api#559): who made it,
 * whether it can still be paid, its total and what is paid, where it happens
 * and the currencies its listings are priced in.
 */
export type Payable = {
  kind: "event" | "asset" | "service";
  id: string;
  userId: string;
  open: boolean;
  total: number;
  paid: number;
  /** Where it happens: the event's place or venue, else the listing's. */
  country: string | null;
  /** Gear and services carry a price currency; venues have none. */
  listingCurrencies: string[];
};

const sum = (rows: { amount: { toNumber(): number } }[]) =>
  rows.reduce((total, r) => total + r.amount.toNumber(), 0);

export default class PayableRepo {
  static async find(id: string): Promise<Payable | null> {
    const booking = await prisma.booking.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        status: true,
        totalAmount: true,
        event: { select: { place: { select: { country: true } } } },
        venueTransactions: {
          where: { included: true },
          select: { venue: { select: { country: true } } },
        },
        assetTransactions: {
          where: { included: true },
          select: { asset: { select: { currency: true } } },
        },
        serviceTransactions: {
          where: { included: true },
          select: { service: { select: { currency: true } } },
        },
      },
    });
    if (booking) {
      return {
        kind: "event",
        id: booking.id,
        userId: booking.userId,
        open: booking.status === BookingStatus.pending,
        total: booking.totalAmount.toNumber(),
        paid: await PayableRepo.paidForBooking(booking.id),
        country:
          booking.event?.place?.country ??
          booking.venueTransactions[0]?.venue.country ??
          null,
        listingCurrencies: [
          ...booking.assetTransactions.map((t) => t.asset.currency),
          ...booking.serviceTransactions.map((t) => t.service.currency),
        ],
      };
    }

    const paid = { where: { status: PaymentStatus.paid } };
    const gear = await prisma.assetBooking.findUnique({
      where: { id },
      select: {
        userId: true,
        status: true,
        paymentStatus: true,
        totalAmount: true,
        asset: { select: { country: true, currency: true } },
        payments: { ...paid, select: { amount: true } },
      },
    });
    if (gear) {
      return {
        kind: "asset",
        id,
        userId: gear.userId,
        open: isItemOpen(gear),
        total: gear.totalAmount.toNumber(),
        paid: sum(gear.payments),
        country: gear.asset.country,
        listingCurrencies: [gear.asset.currency],
      };
    }

    const service = await prisma.serviceBooking.findUnique({
      where: { id },
      select: {
        userId: true,
        status: true,
        paymentStatus: true,
        totalAmount: true,
        service: { select: { country: true, currency: true } },
        payments: { ...paid, select: { amount: true } },
      },
    });
    if (service) {
      return {
        kind: "service",
        id,
        userId: service.userId,
        open: isItemOpen(service),
        total: service.totalAmount.toNumber(),
        paid: sum(service.payments),
        country: service.service.country,
        listingCurrencies: [service.service.currency],
      };
    }
    return null;
  }

  /**
   * What has cleared on an event booking's invoice, refunds not counted;
   * without the payment of [exceptReference], when given, so a payment being
   * judged is not counted against itself.
   */
  static async paidForBooking(
    bookingId: string,
    exceptReference?: string,
  ): Promise<number> {
    const item = await prisma.invoiceItem.findFirst({
      where: { sourceType: InvoiceSourceType.booking, sourceId: bookingId },
      select: { invoiceId: true },
    });
    if (!item) return 0;
    return sum(
      await prisma.payment.findMany({
        where: {
          invoiceId: item.invoiceId,
          status: PaymentStatus.paid,
          ...(exceptReference
            ? {
                OR: [
                  { providerReference: null },
                  { providerReference: { not: exceptReference } },
                ],
              }
            : {}),
        },
        select: { amount: true },
      }),
    );
  }
}

function isItemOpen(b: {
  status: ItemBookingStatus;
  paymentStatus: PaymentStatus;
}): boolean {
  return (
    b.status === ItemBookingStatus.pending &&
    b.paymentStatus !== PaymentStatus.paid
  );
}
