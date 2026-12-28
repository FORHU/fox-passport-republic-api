import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import "./setup";
import { prisma } from "../src/utils/prisma";

vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));
vi.mock("../src/utils/emails/cancellation", () => ({
  sendBookingCancelledEmail: vi.fn().mockResolvedValue(true),
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { cancel: vi.fn(), create: vi.fn(), retrieve: vi.fn() };
    refunds = { create: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));

import BookingSvc from "../src/modules/booking/booking.service";
import BookingRepo from "../src/modules/booking/booking.repository";
import MatchSvc from "../src/modules/match/match.service";
import AvailabilitySvc from "../src/modules/availability/availability.service";
import HostDecline from "../src/modules/booking/booking-host-decline.service";
import PaymentSvc from "../src/modules/payment/payment.service";
import TransactionStatusSvc from "../src/modules/transaction-status/transaction-status.service";
import { takesBookingBeforeLines } from "./helpers/lock-order";

/**
 * Cancelling a paid booking frees its venue, gear and service dates, whatever
 * part of the price comes back (api#545). Before, only an unpaid booking did
 * (#539).
 */
describe("cancelling a paid booking frees its dates (database)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  let owner: string, citizen: string;
  let venueId: string, assetId: string, serviceId: string;
  const policies: Record<number, string> = {};
  let day = 20;

  const makeUser = async (name: string) =>
    (
      await prisma.user.create({
        data: {
          email: `freedates_${name}_${run}@test.com`,
          password: "pw",
          name,
          isEmailVerified: true,
        },
      })
    ).id;

  /**
   * A paid venue booking on its own day, with a gear line and a service line,
   * all approved, under a policy that refunds `percent` now.
   */
  const paidBooking = async (percent: number) => {
    await prisma.venue.update({
      where: { id: venueId },
      data: { cancellationPolicyId: policies[percent] },
    });
    const onDay = (day += 3);
    const start = new Date(Date.now() + onDay * 24 * HOUR);
    const end = new Date(start.getTime() + 6 * HOUR);
    const booking = await BookingSvc.createBooking({
      userId: citizen,
      venueId,
      guestCount: 5,
      startDate: start,
      endDate: end,
    });
    const item = await prisma.invoiceItem.findFirstOrThrow({
      where: { sourceId: booking.id },
      select: { invoiceId: true },
    });
    const payment = await prisma.payment.findFirstOrThrow({
      where: { invoiceId: item.invoiceId },
    });
    await prisma.payment.update({
      where: { id: payment.id },
      data: { status: "paid" },
    });
    await prisma.booking.update({
      where: { id: booking.id },
      data: { status: "confirmed" },
    });
    await prisma.eventVenueTransaction.updateMany({
      where: { bookingId: booking.id },
      data: { status: "approved" },
    });
    await prisma.eventAssetTransaction.create({
      data: {
        eventId: booking.eventId,
        bookingId: booking.id,
        assetId,
        providerId: owner,
        quantity: 1,
        agreedPrice: 100,
        status: "approved",
      },
    });
    await prisma.eventServiceTransaction.create({
      data: {
        eventId: booking.eventId,
        bookingId: booking.id,
        serviceId,
        providerId: owner,
        agreedPrice: 100,
        status: "approved",
      },
    });
    return {
      id: booking.id,
      eventId: booking.eventId,
      onDay,
      start,
      end,
      paid: payment.amount,
    };
  };
  /** The same booking before anything was paid. */
  const makeUnpaid = async (id: string) => {
    await prisma.booking.update({ where: { id }, data: { status: "pending" } });
    await prisma.payment.updateMany({
      where: { invoice: { items: { some: { sourceId: id } } } },
      data: { status: "pending" },
    });
  };
  const statuses = async (bookingId: string) => {
    const where = { where: { bookingId }, select: { status: true } };
    const [venue, asset, service] = await Promise.all([
      prisma.eventVenueTransaction.findMany(where),
      prisma.eventAssetTransaction.findMany(where),
      prisma.eventServiceTransaction.findMany(where),
    ]);
    return {
      venue: venue.map((l) => l.status),
      asset: asset.map((l) => l.status),
      service: service.map((l) => l.status),
    };
  };
  /** Whether gear and the service can be booked again on these dates. */
  const freeAgain = (b: { start: Date; end: Date; eventId: string }) =>
    prisma.$transaction((tx) =>
      AvailabilitySvc.reserve(tx, [
        {
          kind: "asset",
          itemId: assetId,
          quantity: 1,
          dateRange: { start: b.start, end: b.end },
        },
        {
          kind: "service",
          itemId: serviceId,
          dateRange: { start: b.start, end: b.end },
          eventId: b.eventId,
        },
      ]),
    );
  const rebookVenue = (b: { start: Date; end: Date }) =>
    BookingSvc.createBooking({
      userId: citizen,
      venueId,
      guestCount: 5,
      startDate: b.start,
      endDate: b.end,
    });

  beforeAll(async () => {
    owner = await makeUser("owner");
    citizen = await makeUser("citizen");
    for (const percent of [100, 50, 0]) {
      policies[percent] = (
        await prisma.cancellationPolicy.create({
          data: {
            name: `Free dates ${percent} ${run}`,
            rules: { create: { hoursBeforeEvent: 0, refundPercent: percent } },
          },
        })
      ).id;
    }
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: owner,
          category: "indoor",
          name: `Free dates hall ${run}`,
          description: "d",
          capacity: 10,
          price: 1000,
          billingRate: "daily",
          address: "1 Test Street",
          city: "Manila",
          country: "Philippines",
          status: "available",
        },
      })
    ).id;
    assetId = (
      await prisma.asset.create({
        data: {
          ownerId: owner,
          category: "equipment",
          name: `Free dates gear ${run}`,
          description: "d",
          quantity: 1,
          price: 100,
          billingRate: "daily",
          status: "available",
        },
      })
    ).id;
    serviceId = (
      await prisma.service.create({
        data: {
          ownerId: owner,
          category: "entertainment",
          name: `Free dates DJ ${run}`,
          description: "d",
          price: 100,
          billingRate: "hourly",
          status: "available",
        },
      })
    ).id;
  });

  afterAll(async () => {
    const bookings = await prisma.booking.findMany({
      where: { userId: citizen },
      select: { id: true, eventId: true },
    });
    const ids = bookings.map((b) => b.id);
    const items = await prisma.invoiceItem.findMany({
      where: { sourceId: { in: ids } },
      select: { invoiceId: true },
    });
    const invoiceIds = items.map((i) => i.invoiceId);
    const byBooking = { where: { bookingId: { in: ids } } };
    await prisma.refund.deleteMany(byBooking);
    await prisma.payment.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await prisma.eventAssetTransaction.deleteMany(byBooking);
    await prisma.eventServiceTransaction.deleteMany(byBooking);
    await prisma.eventVenueTransaction.deleteMany(byBooking);
    await prisma.booking.deleteMany({ where: { id: { in: ids } } });
    await prisma.event.deleteMany({
      where: { id: { in: bookings.map((b) => b.eventId) } },
    });
    await prisma.asset.deleteMany({ where: { id: assetId } });
    await prisma.service.deleteMany({ where: { id: serviceId } });
    await prisma.venue.deleteMany({ where: { id: venueId } });
    await prisma.cancellationPolicy.deleteMany({
      where: { id: { in: Object.values(policies) } },
    });
    await prisma.user.deleteMany({ where: { id: { in: [owner, citizen] } } });
  });

  for (const percent of [100, 50, 0]) {
    it(`frees venue, gear and service dates with a ${percent}% refund`, async () => {
      const b = await paidBooking(percent);
      // Taken while it's booked.
      await expect(freeAgain(b)).rejects.toThrow();

      await BookingSvc.cancelWithRefunds(b.id, citizen);

      expect(
        (await prisma.booking.findUniqueOrThrow({ where: { id: b.id } }))
          .status,
      ).toBe("cancelled");
      expect(await statuses(b.id)).toEqual({
        venue: ["cancelled"],
        asset: ["cancelled"],
        service: ["cancelled"],
      });
      // The refund is what the policy gives back, nothing more or less.
      const [refund] = await prisma.refund.findMany({
        where: { bookingId: b.id },
      });
      expect(refund.amount.toNumber()).toBe(
        (b.paid.toNumber() * percent) / 100,
      );
      // No payout comes out of a cancelled booking, for any of its lines.
      const byBooking = { where: { bookingId: b.id }, select: { id: true } };
      const lineIds = (
        await Promise.all([
          prisma.eventVenueTransaction.findMany(byBooking),
          prisma.eventAssetTransaction.findMany(byBooking),
          prisma.eventServiceTransaction.findMany(byBooking),
        ])
      )
        .flat()
        .map((l) => l.id);
      expect(
        await prisma.payout.count({
          where: { sourceId: { in: [b.id, ...lineIds] } },
        }),
      ).toBe(0);

      await expect(freeAgain(b)).resolves.toBeUndefined();
      await expect(rebookVenue(b)).resolves.toBeDefined();
    });
  }

  it("keeps the lines of a booking that has started", async () => {
    const b = await paidBooking(100);
    await prisma.booking.update({
      where: { id: b.id },
      data: { status: "active" },
    });
    await BookingRepo.cancelAndFreeDates(b.id);
    expect(await statuses(b.id)).toEqual({
      venue: ["approved"],
      asset: ["approved"],
      service: ["approved"],
    });
  });

  // api#670 (audit INT-05): the cancellation is claimed once, before money moves.
  it("lets only one of two cancels at the same moment claim a paid booking", async () => {
    const b = await paidBooking(100);
    const [one, two] = await Promise.all([
      BookingRepo.claimPaidCancellation(b.id),
      BookingRepo.claimPaidCancellation(b.id),
    ]);
    expect([one, two].filter(Boolean)).toHaveLength(1);
    expect((one ?? two)?.status).toBe("cancelled");
    expect(await statuses(b.id)).toEqual({
      venue: ["cancelled"],
      asset: ["cancelled"],
      service: ["cancelled"],
    });
  });

  // api#930: one order everywhere, or two of these at once deadlock.
  it.each([
    ["claimPaidCancellation"],
    ["cancelAndFreeDates"],
    ["cancelUnpaid"],
  ] as const)("%s takes the booking before its lines", async (action) => {
    const b = await paidBooking(100);
    if (action === "cancelUnpaid") await makeUnpaid(b.id);
    expect(
      await takesBookingBeforeLines(b.id, () => BookingRepo[action](b.id)),
    ).toBe(true);
    expect((await statuses(b.id)).venue).toEqual(["cancelled"]);
  });

  const answers = (["asset", "service", "venue"] as const).flatMap((kind) =>
    (["confirm", "reject", "expire", "cancel", "decline"] as const).map(
      (action) => [kind, action] as const,
    ),
  );
  it.each(answers)(
    "a %s line's %s takes the booking before the line",
    async (kind, action) => {
      const b = await paidBooking(100);
      const query = { where: { bookingId: b.id } };
      await prisma.booking.update({
        where: { id: b.id },
        data: { status: "pending" },
      });
      const line = await (kind === "asset"
        ? prisma.eventAssetTransaction.findFirstOrThrow(query)
        : kind === "service"
          ? prisma.eventServiceTransaction.findFirstOrThrow(query)
          : prisma.eventVenueTransaction.findFirstOrThrow(query));
      if (["confirm", "reject", "expire"].includes(action)) {
        const change = {
          where: { id: line.id },
          data: {
            status: "pending_provider_confirmation" as const,
            confirmationDeadline: new Date(
              Date.now() + (action === "expire" ? -HOUR : HOUR),
            ),
          },
        };
        if (kind === "asset") await prisma.eventAssetTransaction.update(change);
        else if (kind === "service")
          await prisma.eventServiceTransaction.update(change);
        else await prisma.eventVenueTransaction.update(change);
      }
      expect(
        await takesBookingBeforeLines(b.id, () =>
          prisma.$transaction(
            (tx) =>
              TransactionStatusSvc.transition(tx, {
                id: line.id,
                kind,
                action,
                actorId: action === "cancel" ? citizen : line.providerId,
              }),
            { timeout: 15_000 },
          ),
        ),
      ).toBe(true);
      expect((await statuses(b.id))[kind]).toEqual([
        action === "confirm"
          ? "approved"
          : action === "cancel"
            ? "cancelled"
            : "rejected",
      ]);
    },
  );

  it("the host's decline takes the booking before its lines", async () => {
    const b = await paidBooking(100);
    await makeUnpaid(b.id);
    await prisma.event.update({
      where: { id: b.eventId },
      data: { organizerId: owner },
    });
    expect(
      await takesBookingBeforeLines(b.id, () =>
        HostDecline.decline(b.id, owner),
      ),
    ).toBe(true);
    expect(await statuses(b.id)).toEqual({
      venue: ["cancelled"],
      asset: ["cancelled"],
      service: ["cancelled"],
    });
  });

  it("approving a paid booking's lines takes the booking first", async () => {
    const b = await paidBooking(100);
    const pending = {
      where: { bookingId: b.id },
      data: { status: "pending" as const },
    };
    await prisma.eventAssetTransaction.updateMany(pending);
    await prisma.eventServiceTransaction.updateMany(pending);
    await prisma.eventVenueTransaction.updateMany(pending);
    const svc = PaymentSvc as unknown as {
      approveBookingTransactions(id: string): Promise<void>;
    };
    expect(
      await takesBookingBeforeLines(b.id, () =>
        svc.approveBookingTransactions(b.id),
      ),
    ).toBe(true);
    expect((await statuses(b.id)).venue).toEqual(["approved"]);
  });

  it("claims no cancellation of a completed booking", async () => {
    const b = await paidBooking(100);
    await prisma.booking.update({
      where: { id: b.id },
      data: { status: "completed" },
    });
    await expect(BookingRepo.claimPaidCancellation(b.id)).resolves.toBeNull();
    expect((await statuses(b.id)).venue).toEqual(["approved"]);
  });

  it("claims a started booking but keeps its lines", async () => {
    const b = await paidBooking(100);
    await prisma.booking.update({
      where: { id: b.id },
      data: { status: "active" },
    });
    const claimed = await BookingRepo.claimPaidCancellation(b.id);
    expect(claimed?.status).toBe("cancelled");
    expect((await statuses(b.id)).venue).toEqual(["approved"]);
  });

  it("leaves a completed booking as it is", async () => {
    const b = await paidBooking(100);
    await prisma.booking.update({
      where: { id: b.id },
      data: { status: "completed" },
    });
    const after = await BookingRepo.cancelAndFreeDates(b.id);
    expect(after.status).toBe("completed");
    expect((await statuses(b.id)).venue).toEqual(["approved"]);
  });

  it("frees the dates when the Event Foxer declines a paid match", async () => {
    const b = await paidBooking(100);
    await prisma.event.update({
      where: { id: b.eventId },
      data: { organizerId: owner, requestStatus: "pending" },
    });
    await MatchSvc.declineMatch(b.eventId, owner, "Booked elsewhere");
    expect(await statuses(b.id)).toEqual({
      venue: ["cancelled"],
      asset: ["cancelled"],
      service: ["cancelled"],
    });
    await expect(freeAgain(b)).resolves.toBeUndefined();
  });
});
