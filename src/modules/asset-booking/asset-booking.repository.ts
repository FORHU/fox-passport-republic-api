import { prisma, AppTransactionClient } from "../../utils/prisma";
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

export default class AssetBookingRepo {
  static async create(
    data: {
      assetId: string;
      userId: string;
      startDate: Date;
      endDate: Date;
      quantity: number;
      fulfillmentType: string;
      deliveryAddress?: string;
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
    },
    tx: AppTransactionClient = prisma,
  ) {
    return tx.assetBooking.create({
      data: {
        assetId: data.assetId,
        userId: data.userId,
        startDate: data.startDate,
        endDate: data.endDate,
        quantity: data.quantity,
        fulfillmentType: data.fulfillmentType,
        deliveryAddress: data.deliveryAddress,
        notes: data.notes,
        totalAmount: data.totalAmount,
        platformFeeAmount: data.platformFeeAmount,
        feePolicyId: data.feePolicyId,
        discountAmount: data.discountAmount ?? 0,
        voucherId: data.voucherId ?? null,
        cancellationPolicySnapshot: data.cancellationPolicySnapshot,
        ...(data.priceLines && { priceLines: { create: data.priceLines } }),
      },
      include: {
        asset: { include: { images: true } },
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
    return prisma.assetBooking.findMany({
      where: {
        ...(filters?.userId && { userId: filters.userId }),
        ...(filters?.ownerId && { asset: { ownerId: filters.ownerId } }),
        ...(filters?.participantId && {
          OR: [
            { userId: filters.participantId },
            { asset: { ownerId: filters.participantId } },
          ],
        }),
        ...(filters?.status && { status: filters.status }),
      },
      include: {
        asset: { include: { images: true } },
        user: { select: { id: true, name: true, email: true } },
        // api#886: whether the citizen has reviewed it (hides "Rate it").
        review: { select: { id: true, rating: true } },
      },
      orderBy: { createdAt: "desc" },
    });
  }

  static async findById(id: string) {
    return prisma.assetBooking.findUnique({
      where: { id },
      include: {
        asset: {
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
    data: Prisma.AssetBookingUncheckedUpdateManyInput,
    tx: AppTransactionClient = prisma,
    also: Prisma.AssetBookingWhereInput = {},
  ) {
    const { count } = await tx.assetBooking.updateMany({
      where: { ...also, id, status: { in: [...from] } },
      data,
    });
    return count === 1;
  }

  /** Null when the booking was no longer in one of `from`. */
  /** `payoutEligibleAt` as a condition: its protection period is over. */
  private static dueToComplete(now: Date): Prisma.AssetBookingWhereInput {
    const before = new Date(now.getTime() - PAYOUT_PROTECTION_MS);
    return {
      endDate: { lte: before },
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
    return prisma.assetBooking.findMany({
      where: {
        id: ids && { in: ids },
        AND: [this.dueToComplete(now), from ? { endDate: { gte: from } } : {}],
        status: { in: [...COMPLETABLE_STATUSES] },
      },
      select: { id: true },
      orderBy: { endDate: "asc" },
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
  ): Prisma.AssetBookingWhereInput {
    return {
      createdAt: { lt: startedBefore },
      paymentStatus: { in: [PaymentStatus.pending, PaymentStatus.failed] },
      payments: { none: { status: PaymentStatus.paid } },
      totalAmount: { gt: 0 },
      endDate: { gt: now },
    };
  }

  static async findUnpaid(startedBefore: Date, now: Date, take: number) {
    return prisma.assetBooking.findMany({
      where: {
        ...this.unpaidSince(startedBefore, now),
        status: ItemBookingStatus.pending,
      },
      select: {
        id: true,
        userId: true,
        asset: { select: { name: true, ownerId: true } },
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
    return prisma.assetBooking.findUniqueOrThrow({
      where: { id },
      include: {
        asset: { include: { images: true } },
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
    return prisma.assetBooking.findUniqueOrThrow({
      where: { id },
      include: {
        asset: {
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
   * Booked ranges for the citizen-facing calendar — direct bookings
   * (`assetBooking`) alone used to be the whole answer, which left every
   * template-booked event (`eventAssetTransaction`) invisible here: a
   * citizen would see a date as open, submit, and only find out it was
   * unavailable when `AvailabilitySvc` rejected the actual booking. Both
   * sources feed the same physical stock, so both are queried, mirroring
   * `AvailabilitySvc.lockAndCheckAsset`.
   */
  static async getBookedRanges(assetId: string) {
    const now = new Date();
    const [directBookings, templateReservations, asset] = await Promise.all([
      prisma.assetBooking.findMany({
        where: {
          assetId,
          status: { notIn: ["cancelled", "disputed"] },
          endDate: { gte: now },
        },
        select: { startDate: true, endDate: true, quantity: true },
      }),
      prisma.eventAssetTransaction.findMany({
        where: {
          assetId,
          status: { in: [...RESERVING_TRANSACTION_STATUSES] },
          event: { endAt: { gte: now } },
        },
        select: {
          quantity: true,
          event: { select: { startAt: true, endAt: true } },
        },
      }),
      prisma.asset.findUnique({
        where: { id: assetId },
        select: { quantity: true },
      }),
    ]);
    return {
      bookedRanges: [
        ...directBookings.map((b) => ({
          startDate: b.startDate.toISOString().split("T")[0],
          endDate: b.endDate.toISOString().split("T")[0],
          bookedQty: b.quantity,
        })),
        ...templateReservations.map((r) => ({
          startDate: r.event.startAt.toISOString().split("T")[0],
          endDate: r.event.endAt.toISOString().split("T")[0],
          bookedQty: r.quantity,
        })),
      ],
      totalQty: asset?.quantity ?? 0,
    };
  }

  static async confirmArrival(id: string) {
    const changed = await this.changeFrom(
      id,
      ARRIVABLE_STATUSES,
      customerConfirmation(),
    );
    if (!changed) return null;
    return prisma.assetBooking.findUniqueOrThrow({
      where: { id },
      include: {
        asset: {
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
    return prisma.assetBooking.findUniqueOrThrow({
      where: { id },
      include: {
        asset: {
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
    return tx.assetBooking.findUniqueOrThrow({
      where: { id },
      include: {
        asset: {
          include: {
            images: true,
            owner: { select: { id: true, name: true, email: true } },
          },
        },
        user: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /** The citizen's own cancellation — see AssetBookingSvc.cancelWithRefund. */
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
      { endDate: { gt: now } },
    );
    if (!changed) return null;
    return tx.assetBooking.findUniqueOrThrow({
      where: { id },
      include: {
        asset: {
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
