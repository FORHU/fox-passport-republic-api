import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { BookingStatus, Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  requireVerifiedIdentity: vi.fn(),
  eventFindById: vi.fn(),
  eventHasVenue: vi.fn(),
  bookingCreate: vi.fn(),
  bookingFindById: vi.fn(),
  bookingCheckIn: vi.fn(),
  createPayment: vi.fn(),
  settleBooking: vi.fn(),
  cancelExpiredPayments: vi.fn(),
  rewardGrant: vi.fn(),
  issueStamp: vi.fn(),
  createPayouts: vi.fn(),
  syncEventStatus: vi.fn(),
  venueFindUnique: vi.fn(),
  eventCreate: vi.fn(),
  availabilityReserve: vi.fn(),
  templateFindById: vi.fn(),
  createEscrowTransactions: vi.fn(),
  voucherRedemptionCreate: vi.fn(),
  eventVenueTxCreate: vi.fn(),
  countWithdrawnLocked: vi.fn(),
}));

vi.mock("../src/modules/booking/booking.repository", () => ({
  default: {
    create: mocks.bookingCreate,
    findById: mocks.bookingFindById,
    checkIn: mocks.bookingCheckIn,
  },
}));

vi.mock("../src/modules/event-request/event-request.repository", () => ({
  default: {
    findById: mocks.eventFindById,
    hasVenue: mocks.eventHasVenue,
  },
}));

vi.mock("../src/modules/event-request/event-request.service", () => ({
  default: {
    syncStatusFromBookings: mocks.syncEventStatus,
  },
}));

vi.mock("../src/modules/event/event.repository", () => ({
  default: {
    create: mocks.eventCreate,
    createEscrowTransactions: mocks.createEscrowTransactions,
  },
}));

vi.mock("../src/modules/payment/payment.service", () => ({
  default: {
    createPayment: mocks.createPayment,
    settleBooking: mocks.settleBooking,
  },
}));

vi.mock("../src/modules/payment/payment.repository", () => ({
  default: {
    cancelExpiredPayments: mocks.cancelExpiredPayments,
  },
  PENDING_PAYMENT_TTL_MS: 30 * 60 * 1000,
}));

vi.mock("../src/modules/payout/payout.service", () => ({
  default: {
    createPayoutsForEventBooking: mocks.createPayouts,
  },
}));

vi.mock("../src/modules/passport/passport.service", () => ({
  default: {
    issueStamp: mocks.issueStamp,
  },
}));

vi.mock("../src/modules/reward/reward.service", () => ({
  default: {
    grant: mocks.rewardGrant,
  },
}));

vi.mock("../src/modules/availability/availability.service", () => ({
  default: {
    reserve: mocks.availabilityReserve,
  },
}));

vi.mock("../src/modules/event-template/event-template.service", () => ({
  default: {
    getById: mocks.templateFindById,
  },
}));

vi.mock("../src/modules/event-template/template-partners", () => ({
  countWithdrawnLocked: mocks.countWithdrawnLocked,
  hasAgreed: () => true,
  hasWithdrawn: () => false,
  PACKAGE_SUPPLIER_LEFT: "PACKAGE_SUPPLIER_LEFT",
}));

vi.mock("../src/infrastructure/socket/invalidate", () => ({
  announceAdminQueueChanged: vi.fn(),
  announceToAdmins: vi.fn(),
  announceToUser: vi.fn(),
}));

vi.mock("../src/utils/cache-namespaces", () => ({
  bookingCache: {
    invalidateAll: vi.fn().mockResolvedValue(undefined),
    cached: vi.fn((_k: string, _t: number, fn: () => unknown) => fn()),
  },
}));

vi.mock("../src/utils/prisma", () => ({
  prisma: {
    venue: { findUnique: mocks.venueFindUnique },
    voucherRedemption: { create: mocks.voucherRedemptionCreate },
    eventVenueTransaction: { findFirst: vi.fn().mockResolvedValue(null) },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        eventVenueTransaction: { create: mocks.eventVenueTxCreate },
        // A voucher without limits.
        voucher: { findUnique: async () => null },
      }),
    ),
  },
}));

import BookingSvc from "../src/modules/booking/booking.service";

describe("₱0 bookings confirm without a payment (api#574)", () => {
  const startAt = new Date("2027-06-01T10:00:00.000Z");
  const endAt = new Date("2027-06-01T14:00:00.000Z");

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(
      BookingSvc as unknown as { requireVerifiedIdentity: () => Promise<void> },
      "requireVerifiedIdentity",
    ).mockResolvedValue(undefined);
    mocks.eventHasVenue.mockResolvedValue(true);
    mocks.rewardGrant.mockResolvedValue(undefined);
    mocks.syncEventStatus.mockResolvedValue(undefined);
    mocks.createPayouts.mockResolvedValue(undefined);
    mocks.issueStamp.mockResolvedValue(undefined);
    mocks.settleBooking.mockResolvedValue(true);
    mocks.availabilityReserve.mockResolvedValue(undefined);
    mocks.voucherRedemptionCreate.mockResolvedValue({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("confirms a ₱0 event booking immediately with no pending payment and awards 0 fee coins", async () => {
    mocks.eventFindById.mockResolvedValue({
      id: "ev-free-1",
      clientId: "user-1",
      organizerId: "host-1",
      startAt,
      endAt,
      totalAmount: new Prisma.Decimal(0),
      hostMarkupAmount: new Prisma.Decimal(0),
      platformFeeAmount: new Prisma.Decimal(0),
      processingFeeAmount: new Prisma.Decimal(0),
      template: null,
    });
    mocks.bookingCreate.mockResolvedValue({
      id: "bk-free-1",
      eventId: "ev-free-1",
      userId: "user-1",
      status: BookingStatus.pending,
      totalAmount: new Prisma.Decimal(0),
      startAt,
      endAt,
    });

    const booking = await BookingSvc.createBooking({
      eventId: "ev-free-1",
      userId: "user-1",
      guestCount: 2,
      totalAmount: 0,
    });

    // No pending payment created (and therefore no Stripe intent and nothing for the 30-min sweeper to cancel)
    expect(mocks.createPayment).not.toHaveBeenCalled();
    expect(mocks.settleBooking).toHaveBeenCalledWith("bk-free-1");
    expect(booking.status).toBe(BookingStatus.confirmed);

    // Flush the fire-and-forget reward grant import
    await new Promise((r) => setTimeout(r, 0));
    expect(mocks.rewardGrant).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "user-1",
        action: "book_event",
        refId: "bk-free-1",
        bookingFeeAmount: 0,
      }),
    );
  });

  it("still creates a pending payment and leaves status pending for a paid (> ₱0) event booking", async () => {
    mocks.eventFindById.mockResolvedValue({
      id: "ev-paid-1",
      clientId: "user-1",
      organizerId: "host-1",
      startAt,
      endAt,
      totalAmount: new Prisma.Decimal(5000),
      hostMarkupAmount: new Prisma.Decimal(0),
      platformFeeAmount: new Prisma.Decimal(500),
      processingFeeAmount: new Prisma.Decimal(150),
      template: null,
    });
    mocks.bookingCreate.mockResolvedValue({
      id: "bk-paid-1",
      eventId: "ev-paid-1",
      userId: "user-1",
      status: BookingStatus.pending,
      totalAmount: new Prisma.Decimal(5000),
      startAt,
      endAt,
    });

    const booking = await BookingSvc.createBooking({
      eventId: "ev-paid-1",
      userId: "user-1",
      guestCount: 2,
      totalAmount: 5000,
    });

    expect(mocks.createPayment).toHaveBeenCalledTimes(1);
    expect(mocks.createPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingId: "bk-paid-1",
        amount: 5000,
        method: "pending",
      }),
    );
    expect(mocks.settleBooking).not.toHaveBeenCalled();
    expect(booking.status).toBe(BookingStatus.pending);
  });

  it("confirms a ₱0 direct venue booking immediately when no approval is needed, with no pending payment", async () => {
    mocks.venueFindUnique.mockResolvedValue({
      id: "venue-1",
      mayorId: "mayor-1",
      price: new Prisma.Decimal(0),
      billingRate: "daily",
      capacity: 100,
      name: "Community Park",
      description: "Free public space",
      status: "available",
      city: "Manila",
      state: "Metro Manila",
      country: "PH",
      mayor: { id: "mayor-1" },
    });
    vi.spyOn(
      BookingSvc as unknown as { priceVenueBooking: () => Promise<unknown> },
      "priceVenueBooking",
    ).mockResolvedValue({
      itemsTotal: 0,
      discountAmount: 0,
      voucherId: null,
      discountedItemsTotal: 0,
      platformFeeAmount: 0,
      totalAmount: 0,
      needsApproval: false,
      extraGuests: 0,
      periods: 1,
      feePercent: 0,
      fixedFee: 0,
    });
    mocks.eventCreate.mockResolvedValue({ id: "ev-venue-free-1" });
    mocks.bookingCreate.mockResolvedValue({
      id: "bk-venue-free-1",
      eventId: "ev-venue-free-1",
      userId: "user-1",
      status: BookingStatus.pending,
      totalAmount: new Prisma.Decimal(0),
      startAt,
      endAt,
    });

    const booking = await BookingSvc.createBooking({
      venueId: "venue-1",
      userId: "user-1",
      startDate: startAt.toISOString(),
      endDate: endAt.toISOString(),
      guestCount: 5,
      totalAmount: 0,
    });

    expect(mocks.createPayment).not.toHaveBeenCalled();
    expect(mocks.settleBooking).toHaveBeenCalledWith("bk-venue-free-1");
    expect(booking.status).toBe(BookingStatus.confirmed);
  });

  it("does not confirm a ₱0 direct venue booking while mayor approval is required, and creates no pending payment", async () => {
    mocks.venueFindUnique.mockResolvedValue({
      id: "venue-1",
      mayorId: "mayor-1",
      price: new Prisma.Decimal(0),
      billingRate: "daily",
      capacity: 100,
      name: "Community Hall",
      description: "Capacity-checked hall",
      status: "available",
      city: "Manila",
      state: "Metro Manila",
      country: "PH",
      mayor: { id: "mayor-1" },
    });
    vi.spyOn(
      BookingSvc as unknown as { priceVenueBooking: () => Promise<unknown> },
      "priceVenueBooking",
    ).mockResolvedValue({
      itemsTotal: 0,
      discountAmount: 0,
      voucherId: null,
      discountedItemsTotal: 0,
      platformFeeAmount: 0,
      totalAmount: 0,
      needsApproval: true,
      extraGuests: 0,
      periods: 1,
      feePercent: 0,
      fixedFee: 0,
    });
    mocks.eventCreate.mockResolvedValue({ id: "ev-venue-free-2" });
    mocks.bookingCreate.mockResolvedValue({
      id: "bk-venue-free-2",
      eventId: "ev-venue-free-2",
      userId: "user-1",
      status: BookingStatus.pending,
      totalAmount: new Prisma.Decimal(0),
      startAt,
      endAt,
    });

    const booking = await BookingSvc.createBooking({
      venueId: "venue-1",
      userId: "user-1",
      startDate: startAt.toISOString(),
      endDate: endAt.toISOString(),
      guestCount: 500,
      totalAmount: 0,
    });

    expect(mocks.createPayment).not.toHaveBeenCalled();
    expect(mocks.settleBooking).not.toHaveBeenCalled();
    expect(booking.status).toBe(BookingStatus.pending);
  });

  it("records voucher redemption when a 100%-off voucher makes a direct venue booking ₱0", async () => {
    mocks.venueFindUnique.mockResolvedValue({
      id: "venue-1",
      mayorId: "mayor-1",
      price: new Prisma.Decimal(0),
      billingRate: "daily",
      capacity: 100,
      name: "Community Park",
      description: "Voucher-covered venue",
      status: "available",
      city: "Manila",
      state: "Metro Manila",
      country: "PH",
      mayor: { id: "mayor-1" },
    });
    vi.spyOn(
      BookingSvc as unknown as { priceVenueBooking: () => Promise<unknown> },
      "priceVenueBooking",
    ).mockResolvedValue({
      itemsTotal: 2000,
      discountAmount: 2000,
      voucherId: "voucher-100",
      discountedItemsTotal: 0,
      platformFeeAmount: 0,
      totalAmount: 0,
      needsApproval: false,
      extraGuests: 0,
      periods: 1,
      feePercent: 0,
      fixedFee: 0,
    });
    mocks.eventCreate.mockResolvedValue({ id: "ev-venue-v100" });
    mocks.bookingCreate.mockResolvedValue({
      id: "bk-venue-v100",
      eventId: "ev-venue-v100",
      userId: "user-1",
      status: BookingStatus.pending,
      totalAmount: new Prisma.Decimal(0),
      startAt,
      endAt,
    });

    const booking = await BookingSvc.createBooking({
      venueId: "venue-1",
      userId: "user-1",
      startDate: startAt.toISOString(),
      endDate: endAt.toISOString(),
      guestCount: 4,
      totalAmount: 0,
      voucherCode: "FREE100",
    });

    expect(mocks.createPayment).not.toHaveBeenCalled();
    expect(mocks.settleBooking).toHaveBeenCalledWith("bk-venue-v100");
    expect(booking.status).toBe(BookingStatus.confirmed);
    expect(mocks.voucherRedemptionCreate).toHaveBeenCalledWith({
      data: {
        voucherId: "voucher-100",
        userId: "user-1",
        eventId: "ev-venue-v100",
        discountAmount: 2000,
      },
    });
  });

  it("checks in a confirmed ₱0 booking and issues the passport stamp as for a paid booking", async () => {
    const confirmedFree = {
      id: "bk-free-1",
      eventId: "ev-free-1",
      userId: "user-1",
      status: BookingStatus.confirmed,
      checkedIn: false,
      totalAmount: new Prisma.Decimal(0),
      event: { id: "ev-free-1", organizerId: "host-1", templateId: null },
    };
    const completedFree = {
      ...confirmedFree,
      status: BookingStatus.completed,
      checkedIn: true,
    };
    mocks.bookingFindById
      .mockResolvedValueOnce(confirmedFree)
      .mockResolvedValueOnce(completedFree);
    mocks.bookingCheckIn.mockResolvedValue(true);

    const result = await BookingSvc.checkInAndSettle("bk-free-1", "host-1");

    expect(mocks.bookingCheckIn).toHaveBeenCalledWith("bk-free-1");
    expect(mocks.issueStamp).toHaveBeenCalledWith("bk-free-1", {
      byReview: false,
    });
    expect(result.booking?.status).toBe(BookingStatus.completed);
  });
});
