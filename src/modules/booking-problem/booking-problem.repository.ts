import {
  BookingProblemStatus,
  BookingStatus,
  Prisma,
  RefundStatus,
} from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { payoutEligibleAt } from "../../utils/booking-status";

const PAID: BookingStatus[] = [
  BookingStatus.confirmed,
  BookingStatus.active,
  BookingStatus.completed,
];
const line = { select: { providerId: true } } as const;

export type NotReported = "not_paid" | "too_late" | "already_open";

export default class BookingProblemRepo {
  /**
   * Reports one. The booking is locked, so it can't complete in between, and a
   * second report at the same moment waits and finds the first.
   */
  static async report(bookingId: string, reporterId: string, details: string) {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`;
      const booking = await tx.booking.findUnique({
        where: { id: bookingId, userId: reporterId },
        include: { problems: { where: { status: "open" } } },
      });
      if (!booking) return null;
      const refuse = (why: NotReported) => ({ why, problem: null });
      if (!PAID.includes(booking.status)) return refuse("not_paid");
      if (booking.problems.length) return refuse("already_open");
      // One still open is never too late: nobody has been paid for it.
      if (
        booking.status === BookingStatus.completed &&
        new Date() >=
          payoutEligibleAt(booking.endAt, booking.customerConfirmedAt)
      ) {
        return refuse("too_late");
      }
      const problem = await tx.bookingProblem.create({
        data: { bookingId, reporterId, details },
      });
      return { why: null, problem };
    });
  }

  static listForBooker(bookingId: string, userId: string) {
    return prisma.booking.findUnique({
      where: { id: bookingId, userId },
      select: {
        problems: {
          omit: { decidedById: true },
          orderBy: { createdAt: "desc" },
        },
      },
    });
  }

  static async list(
    status: BookingProblemStatus | undefined,
    page: number,
    limit: number,
  ) {
    const where = { status };
    const [items, total] = await Promise.all([
      prisma.bookingProblem.findMany({
        where,
        include: {
          booking: {
            select: {
              id: true,
              status: true,
              startAt: true,
              endAt: true,
              totalAmount: true,
              user: { select: { id: true, name: true } },
              event: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.bookingProblem.count({ where }),
    ]);
    return { items, total };
  }

  static find(id: string) {
    return prisma.bookingProblem.findUnique({ where: { id } });
  }

  /** Who the booking is about: its name, its booker and everyone it pays. */
  static async parties(bookingId: string) {
    const b = await prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      select: {
        userId: true,
        event: { select: { name: true, organizerId: true } },
        assetTransactions: line,
        serviceTransactions: line,
        venueTransactions: line,
      },
    });
    const payees = new Set([
      b.event.organizerId,
      ...[
        ...b.assetTransactions,
        ...b.serviceTransactions,
        ...b.venueTransactions,
      ].map((l) => l.providerId),
    ]);
    payees.delete(b.userId);
    return { name: b.event.name, bookerId: b.userId, payeeIds: [...payees] };
  }

  /** Whether money was given back on the booking since `since`. */
  static async refundedSince(bookingId: string, since: Date) {
    const count = await prisma.refund.count({
      where: {
        createdAt: { gte: since },
        amount: { gt: 0 },
        status: { in: [RefundStatus.pending, RefundStatus.succeeded] },
        OR: [
          { bookingId },
          { assetTransaction: { bookingId } },
          { serviceTransaction: { bookingId } },
          { venueTransaction: { bookingId } },
        ] satisfies Prisma.RefundWhereInput[],
      },
    });
    return count > 0;
  }

  /** Once: a second decision matches nothing and gets null. */
  static async decide(
    id: string,
    status: "upheld" | "dismissed",
    decidedById: string,
    decision: string,
  ) {
    const { count } = await prisma.bookingProblem.updateMany({
      where: { id, status: BookingProblemStatus.open },
      data: { status, decision, decidedById, decidedAt: new Date() },
    });
    return count === 1 ? this.find(id) : null;
  }
}
