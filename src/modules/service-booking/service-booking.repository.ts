import { prisma, AppTransactionClient } from "../../utils/prisma";
import { manilaDays } from "../../utils/manila-day";
import { Prisma, ItemBookingStatus, PaymentStatus } from "@prisma/client";
import {
  ARRIVABLE_STATUSES,
  OPEN_STATUSES,
  statusChange,
  COMPLETABLE_STATUSES,
  customerConfirmation,
  PAYOUT_PROTECTION_MS,
} from "../../utils/booking-status";
import { RESERVING_TRANSACTION_STATUSES } from "../availability/availability.types";
import type { PriceLineTerms } from "../pricing/booking-price-lines";

/** api#857: a booking's sessions, in order. */
const SESSIONS = {
  select: { startAt: true, endAt: true },
  orderBy: { position: "asc" as const },
};

export default class ServiceBookingRepo {
  static async create(
    data: {
      serviceId: string;
      userId: string;
      scheduledDate: Date;
      endDate?: Date;
      guestCount?: number;
      location: string;
      notes?: string;
      totalAmount: number;
      platformFeeAmount: number;
      /** The fee policy it was priced under; null is the older fees. */
      feePolicyId: string | null;
      discountAmount?: number;
      voucherId?: string | null;
      cancellationPolicySnapshot?: Prisma.InputJsonValue;
      /** What was agreed, for any later change (api#851). */
      priceLines?: PriceLineTerms[];
      /** api#857: the times reserved, in order. */
      sessions?: { startAt: Date; endAt: Date }[];
    },
    tx: AppTransactionClient = prisma,
  ) {
    return tx.serviceBooking.create({
      data: {
        serviceId: data.serviceId,
        userId: data.userId,
        scheduledDate: data.scheduledDate,
        endDate: data.endDate,
        guestCount: data.guestCount ?? 1,
        location: data.location,
        notes: data.notes,
        totalAmount: data.totalAmount,
        platformFeeAmount: data.platformFeeAmount,
        feePolicyId: data.feePolicyId,
        discountAmount: data.discountAmount ?? 0,
        voucherId: data.voucherId ?? null,
        cancellationPolicySnapshot: data.cancellationPolicySnapshot,
        ...(data.priceLines && { priceLines: { create: data.priceLines } }),
        ...(data.sessions && {
          sessions: {
            create: data.sessions.map((s, position) => ({ ...s, position })),
          },
        }),
      },
      include: {
        sessions: SESSIONS,
        service: { include: { images: true } },
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  static async findAll(filters?: {
    userId?: string;
    ownerId?: string;
    // Either side of the booking: the person who booked or the listing owner.
    participantId?: string;
    status?: ItemBookingStatus;
  }) {
    return prisma.serviceBooking.findMany({
      where: {
        ...(filters?.userId && { userId: filters.userId }),
        ...(filters?.ownerId && { service: { ownerId: filters.ownerId } }),
        ...(filters?.participantId && {
          OR: [
            { userId: filters.participantId },
            { service: { ownerId: filters.participantId } },
          ],
        }),
        ...(filters?.status && { status: filters.status }),
      },
      include: {
        sessions: SESSIONS,
        service: { include: { images: true } },
        user: { select: { id: true, name: true, email: true } },
        // api#886: whether the citizen has reviewed it (hides "Rate it").
        review: { select: { id: true, rating: true } },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  static async findById(id: string) {
    return prisma.serviceBooking.findUnique({
      where: { id },
      include: {
        sessions: SESSIONS,
        service: {
          include: {
            images: true,
            owner: { select: { id: true, name: true, email: true } },
            cancellationPolicy: { include: { rules: true } },
          },
        },
        user: { select: { id: true, name: true, email: true } },
        // api#886: whether the citizen has reviewed it (hides "Rate it").
        review: { select: { id: true, rating: true } },
        payments: {
          orderBy: { createdAt: "desc" },
        },
        refunds: {
          orderBy: { createdAt: "desc" },
        },
      },
    });
  }

  /**
   * Writes `data` only while the booking is still in one of `from`, as one
   * step. False when it isn't, and then nothing changed (api#553).
   */
  private static async changeFrom(
    id: string,
    from: readonly ItemBookingStatus[],
    data: Prisma.ServiceBookingUncheckedUpdateManyInput,
    tx: AppTransactionClient = prisma,
    also: Prisma.ServiceBookingWhereInput = {},
  ) {
    const { count } = await tx.serviceBooking.updateMany({
      where: { ...also, id, status: { in: [...from] } },
      data,
    });
    return count === 1;
  }

  /** `payoutEligibleAt` as a condition: its protection period is over. */
  private static dueToComplete(now: Date): Prisma.ServiceBookingWhereInput {
    const before = new Date(now.getTime() - PAYOUT_PROTECTION_MS);
    return {
      AND: [
        {
          OR: [
            { endDate: { lte: before } },
            { endDate: null, scheduledDate: { lte: before } },
          ],
        },
        { sessions: { none: { endAt: { gt: before } } } },
      ],
      OR: [
        { customerConfirmedAt: null },
        { customerConfirmedAt: { lte: before } },
      ],
    };
  }

  /** Paid bookings due to complete (api#984), the longest over first. */
  static async findDueToComplete(
    now: Date,
    take: number,
    from?: Date,
    ids?: string[],
  ) {
    return prisma.serviceBooking.findMany({
      where: {
        id: ids && { in: ids },
        AND: [
          this.dueToComplete(now),
          from
            ? {
                OR: [
                  { scheduledDate: { gte: from } },
                  { endDate: { gte: from } },
                  { sessions: { some: { endAt: { gte: from } } } },
                ],
              }
            : {},
        ],
        status: { in: [...COMPLETABLE_STATUSES] },
      },
      select: { id: true },
      orderBy: { scheduledDate: "asc" },
      take,
    });
  }

  /**
   * Completes one that is due, checked in the write itself: null when it was
   * extended, confirmed, disputed or completed meanwhile.
   */
  static async completeDue(id: string, now: Date = new Date()) {
    const changed = await this.changeFrom(
      id,
      COMPLETABLE_STATUSES,
      statusChange(ItemBookingStatus.completed),
      prisma,
      this.dueToComplete(now),
    );
    return changed ? this.findChanged(id) : null;
  }

  /**
   * Never paid, started before `startedBefore`, and still to come: a booking
   * that is over blocks nothing, so it stays as it is.
   */
  private static unpaidSince(
    startedBefore: Date,
    now: Date,
  ): Prisma.ServiceBookingWhereInput {
    return {
      createdAt: { lt: startedBefore },
      paymentStatus: { in: [PaymentStatus.pending, PaymentStatus.failed] },
      payments: { none: { status: PaymentStatus.paid } },
      totalAmount: { gt: 0 },
      OR: [
        { endDate: { gt: now } },
        { endDate: null, scheduledDate: { gt: now } },
      ],
    };
  }

  static async findUnpaid(startedBefore: Date, now: Date, take: number) {
    return prisma.serviceBooking.findMany({
      where: {
        ...this.unpaidSince(startedBefore, now),
        status: ItemBookingStatus.pending,
      },
      select: {
        id: true,
        userId: true,
        service: { select: { name: true, ownerId: true } },
      },
      orderBy: { createdAt: "asc" },
      take,
    });
  }

  /** Checked again in the write: false when it was paid or closed meanwhile. */
  static async cancelUnpaid(id: string, startedBefore: Date, now: Date) {
    return this.changeFrom(
      id,
      [ItemBookingStatus.pending],
      { status: ItemBookingStatus.cancelled },
      prisma,
      this.unpaidSince(startedBefore, now),
    );
  }

  /** Null when the booking was no longer in one of `from`. */
  static async updateStatus(
    id: string,
    status: ItemBookingStatus,
    from: readonly ItemBookingStatus[],
    byCustomer = false,
  ) {
    const data =
      byCustomer && status === ItemBookingStatus.active
        ? customerConfirmation()
        : statusChange(status);
    return (await this.changeFrom(id, from, data))
      ? this.findChanged(id)
      : null;
  }

  private static async findChanged(id: string) {
    return prisma.serviceBooking.findUniqueOrThrow({
      where: { id },
      include: {
        service: { include: { images: true } },
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  static async confirmPayment(
    id: string,
    transactionId: string,
    method: string,
  ) {
    const changed = await this.changeFrom(id, ["pending"], {
      status: ItemBookingStatus.confirmed,
      paymentStatus: PaymentStatus.paid,
      paymentTransactionId: transactionId,
      paymentMethod: method,
    });
    if (!changed) return null;
    return prisma.serviceBooking.findUniqueOrThrow({
      where: { id },
      include: {
        service: {
          include: {
            images: true,
            owner: { select: { id: true, name: true, email: true } },
          },
        },
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /**
   * Booked days for the citizen-facing calendar — direct bookings
   * (`serviceBooking`) alone used to be the whole answer (and only their
   * `scheduledDate`, ignoring a multi-day booking's own `endDate`), which
   * left both template-booked events (`eventServiceTransaction`) and the
   * later days of a multi-day direct booking invisible here. Both sources
   * feed the same calendar, so both are queried and fully expanded,
   * mirroring `AvailabilitySvc.lockAndCheckService`.
   */
  static async getBookedDates(serviceId: string): Promise<string[]> {
    const now = new Date();
    const [directBookings, templateReservations] = await Promise.all([
      prisma.serviceBooking.findMany({
        where: {
          serviceId,
          status: { notIn: ["cancelled", "disputed"] },
          OR: [
            { endDate: { gte: now } },
            { endDate: null, scheduledDate: { gte: now } },
          ],
        },
        select: {
          scheduledDate: true,
          endDate: true,
          sessions: { select: { startAt: true, endAt: true } },
        },
      }),
      prisma.eventServiceTransaction.findMany({
        where: {
          serviceId,
          status: { in: [...RESERVING_TRANSACTION_STATUSES] },
          event: { endAt: { gte: now } },
        },
        select: { event: { select: { startAt: true, endAt: true } } },
      }),
    ]);

    const days = new Set<string>();
    const addRange = (start: Date, end: Date) => {
      for (const day of manilaDays(start, end)) days.add(day);
    };

    for (const b of directBookings) {
      if (b.sessions.length === 0)
        addRange(b.scheduledDate, b.endDate ?? b.scheduledDate);
      for (const session of b.sessions)
        addRange(session.startAt, session.endAt);
    }
    for (const r of templateReservations) {
      addRange(r.event.startAt, r.event.endAt);
    }

    return [...days].sort();
  }

  static async confirmArrival(id: string) {
    const changed = await this.changeFrom(
      id,
      ARRIVABLE_STATUSES,
      customerConfirmation(),
    );
    if (!changed) return null;
    return prisma.serviceBooking.findUniqueOrThrow({
      where: { id },
      include: {
        service: {
          include: {
            images: true,
            owner: { select: { id: true, name: true, email: true } },
          },
        },
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  static async dispute(id: string, reason?: string) {
    const changed = await this.changeFrom(id, OPEN_STATUSES, {
      status: ItemBookingStatus.disputed,
      disputeReason: reason ?? null,
      disputeAt: new Date(),
    });
    if (!changed) return null;
    return prisma.serviceBooking.findUniqueOrThrow({
      where: { id },
      include: {
        service: {
          include: {
            images: true,
            owner: { select: { id: true, name: true, email: true } },
          },
        },
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  static async providerCancel(
    id: string,
    reason: string,
    tx: AppTransactionClient = prisma,
  ) {
    const changed = await this.changeFrom(
      id,
      OPEN_STATUSES,
      {
        status: ItemBookingStatus.cancelled,
        providerCancelledAt: new Date(),
        providerCancelReason: reason,
      },
      tx,
    );
    if (!changed) return null;
    return tx.serviceBooking.findUniqueOrThrow({
      where: { id },
      include: {
        service: {
          include: {
            images: true,
            owner: { select: { id: true, name: true, email: true } },
          },
        },
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /** The citizen's own cancellation — see ServiceBookingSvc.cancelWithRefund. */
  /**
   * The citizen's cancel. Only while the booking isn't over: the end date is in
   * the same write as the status, so a booking can't end between the check and
   * the change (api#894).
   */
  static async cancel(
    id: string,
    tx: AppTransactionClient = prisma,
    now: Date = new Date(),
  ) {
    const changed = await this.changeFrom(
      id,
      OPEN_STATUSES,
      {
        status: ItemBookingStatus.cancelled,
      },
      tx,
      {
        OR: [
          { endDate: { gt: now } },
          { endDate: null, scheduledDate: { gt: now } },
        ],
      },
    );
    if (!changed) return null;
    return tx.serviceBooking.findUniqueOrThrow({
      where: { id },
      include: {
        service: {
          include: {
            images: true,
            owner: { select: { id: true, name: true, email: true } },
          },
        },
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }
}
