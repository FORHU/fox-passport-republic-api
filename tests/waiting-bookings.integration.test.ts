import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import "./setup";
import { prisma } from "../src/utils/prisma";

vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { cancel: vi.fn(), create: vi.fn(), retrieve: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));

import BookingSvc from "../src/modules/booking/booking.service";
import PaymentSvc from "../src/modules/payment/payment.service";
import TransactionStatusSvc from "../src/modules/transaction-status/transaction-status.service";
import ConfirmationDeadlineSweepSvc from "../src/modules/transaction-status/confirmation-deadline-sweep.service";

/**
 * An unpaid booking lapses after 30 minutes, but not while it waits for an
 * owner or Supplier, nor before the citizen had time to pay once they answered
 * (#539). A booking that does lapse frees its dates.
 */
describe("unpaid bookings waiting for an answer (database)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  let owner: string, citizen: string, venueId: string, assetId: string;
  let day = 10;

  const makeUser = async (name: string) =>
    (
      await prisma.user.create({
        data: {
          email: `waiting_${name}_${run}@test.com`,
          password: "pw",
          name,
          isEmailVerified: true,
        },
      })
    ).id;

  /** A venue booking on its own day; 15 guests is over the capacity of 10. */
  const book = async (guests: number, onDay = (day += 3)) => {
    const start = new Date(Date.now() + onDay * 24 * HOUR);
    const booking = await BookingSvc.createBooking({
      userId: citizen,
      venueId,
      guestCount: guests,
      startDate: start,
      endDate: new Date(start.getTime() + 6 * HOUR),
    });
    return { id: booking.id, eventId: booking.eventId, onDay };
  };
  const paymentOf = async (bookingId: string) => {
    const item = await prisma.invoiceItem.findFirstOrThrow({
      where: { sourceId: bookingId },
      select: { invoiceId: true },
    });
    return prisma.payment.findFirstOrThrow({
      where: { invoiceId: item.invoiceId },
    });
  };
  /** The booking's payment as it would be `minutes` after booking. */
  const lapse = async (bookingId: string, minutes = 31) => {
    const payment = await paymentOf(bookingId);
    await prisma.payment.update({
      where: { id: payment.id },
      data: { createdAt: new Date(Date.now() - minutes * 60_000) },
    });
    await PaymentSvc.sweepExpiredPayments();
  };
  const statusOf = async (id: string) =>
    (await prisma.booking.findUniqueOrThrow({ where: { id } })).status;
  const lineOf = (bookingId: string) =>
    prisma.eventVenueTransaction.findFirstOrThrow({ where: { bookingId } });
  const answer = async (bookingId: string, action: "confirm" | "reject") => {
    const { id } = await lineOf(bookingId);
    return prisma.$transaction((tx) =>
      TransactionStatusSvc.transition(tx, {
        id,
        kind: "venue",
        action,
        actorId: owner,
      }),
    );
  };
  const setExpiry = (id: string, at: Date) =>
    prisma.booking.update({ where: { id }, data: { expiresAt: at } });
  const addGear = (
    b: { id: string; eventId: string },
    status: "pending_provider_confirmation" | "rejected",
  ) =>
    prisma.eventAssetTransaction.create({
      data: {
        eventId: b.eventId,
        bookingId: b.id,
        assetId,
        providerId: owner,
        quantity: 1,
        agreedPrice: 100,
        status,
        confirmationDeadline: new Date(Date.now() + 23 * HOUR),
      },
    });

  beforeAll(async () => {
    owner = await makeUser("owner");
    citizen = await makeUser("citizen");
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: owner,
          category: "indoor",
          name: `Waiting hall ${run}`,
          description: "d",
          capacity: 10,
          price: 1000,
          extraGuestRate: 50,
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
          name: `Waiting gear ${run}`,
          description: "d",
          quantity: 5,
          price: 100,
          billingRate: "daily",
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
    await prisma.payment.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await prisma.eventAssetTransaction.deleteMany(byBooking);
    await prisma.eventVenueTransaction.deleteMany(byBooking);
    await prisma.booking.deleteMany({ where: { id: { in: ids } } });
    await prisma.event.deleteMany({
      where: { id: { in: bookings.map((b) => b.eventId) } },
    });
    await prisma.asset.deleteMany({ where: { id: assetId } });
    await prisma.venue.deleteMany({ where: { id: venueId } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, citizen] } } });
  });

  it("an ordinary unpaid booking still lapses after 30 minutes, and frees its date", async () => {
    const b = await book(5);
    await lapse(b.id, 29);
    expect(await statusOf(b.id)).toBe("pending");
    await lapse(b.id);
    expect(await statusOf(b.id)).toBe("cancelled");
    expect((await paymentOf(b.id)).status).toBe("cancelled");
    expect((await lineOf(b.id)).status).toBe("cancelled");
    await expect(book(5, b.onDay)).resolves.toBeDefined();
  });

  it("keeps a booking that waits for the owner, for as long as it waits", async () => {
    const b = await book(15);
    await lapse(b.id, 31);
    await lapse(b.id, 23 * 60);
    expect(await statusOf(b.id)).toBe("pending");
    expect((await paymentOf(b.id)).status).toBe("pending");
  });

  it("keeps a booking with an added item that waits for its Supplier", async () => {
    const b = await book(5);
    await addGear(b, "pending_provider_confirmation");
    await lapse(b.id);
    expect(await statusOf(b.id)).toBe("pending");
  });

  it("gives 24 hours to pay from a yes given late, then lapses", async () => {
    const b = await book(15);
    await lapse(b.id, 23 * 60);
    const before = Date.now();
    await answer(b.id, "confirm");
    const { expiresAt } = await prisma.booking.findUniqueOrThrow({
      where: { id: b.id },
    });
    expect(expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 24 * HOUR);

    await lapse(b.id, 23 * 60);
    expect(await statusOf(b.id)).toBe("pending");

    await setExpiry(b.id, new Date(Date.now() - 1000));
    await lapse(b.id, 23 * 60);
    expect(await statusOf(b.id)).toBe("cancelled");
    expect((await lineOf(b.id)).status).toBe("cancelled");
    await expect(book(5, b.onDay)).resolves.toBeDefined();
  });

  it("takes a payment made hours after booking, once the owner said yes", async () => {
    const b = await book(15);
    await answer(b.id, "confirm");
    await lapse(b.id, 5 * 60);
    await PaymentSvc.updatePayment((await paymentOf(b.id)).id, {
      paymentStatus: "paid",
    });
    expect(await statusOf(b.id)).toBe("confirmed");
  });

  it("still refuses a late payment for a booking that didn't wait", async () => {
    const b = await book(5);
    const payment = await paymentOf(b.id);
    await prisma.payment.update({
      where: { id: payment.id },
      data: { createdAt: new Date(Date.now() - 31 * 60_000) },
    });
    await expect(
      PaymentSvc.updatePayment(payment.id, { paymentStatus: "paid" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await statusOf(b.id)).toBe("cancelled");
  });

  it("lets go of a request the owner refused, and its date", async () => {
    const b = await book(15);
    await answer(b.id, "reject");
    await lapse(b.id);
    expect(await statusOf(b.id)).toBe("cancelled");
    await expect(book(5, b.onDay)).resolves.toBeDefined();
  });

  it("lets go of a request nobody answered by its deadline, and its date", async () => {
    const b = await book(15);
    const { id } = await lineOf(b.id);
    await prisma.eventVenueTransaction.update({
      where: { id },
      data: { confirmationDeadline: new Date(Date.now() - 60_000) },
    });
    await ConfirmationDeadlineSweepSvc.runSweep();
    expect((await lineOf(b.id)).status).toBe("rejected");
    await lapse(b.id, 25 * 60);
    expect(await statusOf(b.id)).toBe("cancelled");
    await expect(book(5, b.onDay)).resolves.toBeDefined();
  });

  it("leaves time to replace one refused item while the rest is still booked", async () => {
    const b = await book(5);
    await addGear(b, "rejected");
    await lapse(b.id);
    expect(await statusOf(b.id)).toBe("pending");
    await setExpiry(b.id, new Date(Date.now() - 1000));
    await lapse(b.id);
    expect(await statusOf(b.id)).toBe("cancelled");
  });

  it("frees the date when the citizen cancels before paying", async () => {
    for (const guests of [5, 15]) {
      const b = await book(guests);
      await BookingSvc.cancelWithRefunds(b.id, citizen);
      expect(await statusOf(b.id)).toBe("cancelled");
      expect((await lineOf(b.id)).status).toBe("cancelled");
      await expect(book(5, b.onDay)).resolves.toBeDefined();
    }
  });

  it("leaves a paid booking and its lines alone", async () => {
    const b = await book(5);
    await prisma.booking.update({
      where: { id: b.id },
      data: { status: "confirmed" },
    });
    await lapse(b.id);
    expect(await statusOf(b.id)).toBe("confirmed");
    expect((await lineOf(b.id)).status).toBe("pending");
  });
});
