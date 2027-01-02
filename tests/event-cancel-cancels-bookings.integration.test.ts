import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { prisma } from "../src/utils/prisma";
import { takesBookingBeforeLines } from "./helpers/lock-order";

/**
 * api#704: cancelling an event cancels its live bookings with it, refuses
 * their tickets at the door, and an invoice nothing was refunded on stays
 * `paid` instead of `partially_refunded`. Deletes only what it creates.
 */

const refundsCreate = vi.hoisted(() =>
  vi.fn(async () => ({ id: "re_test", status: "succeeded" })),
);
const notificationCreate = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("stripe", () => ({
  default: class {
    checkout = { sessions: { create: vi.fn() } };
    paymentIntents = { retrieve: vi.fn(), cancel: vi.fn() };
    refunds = { create: refundsCreate };
    transfers = { createReversal: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: notificationCreate },
}));

const EventCheckoutSvc = (
  await import("../src/modules/payment/event-checkout.service")
).default;
const { assertDoorOpen } =
  await import("../src/modules/booking/booking.service");
const InvoiceSvc = (await import("../src/modules/payment/invoice.service"))
  .default;
const BookingSvc = (await import("../src/modules/booking/booking.service"))
  .default;

describe("Cancelling an event cancels its bookings (api#704)", () => {
  const runId = Math.random().toString(36).substring(7);
  let clientId: string;
  let providerId: string;
  let zeroPolicyId: string;
  const eventIds: string[] = [];
  const assetIds: string[] = [];
  const invoiceIds: string[] = [];

  beforeAll(async () => {
    const mk = (tag: string) =>
      prisma.user.create({
        data: {
          email: `cancel_event_${tag}_${runId}@test.com`,
          password: "pw",
          name: tag,
        },
      });
    clientId = (await mk("client")).id;
    providerId = (await mk("provider")).id;
    // An explicit 0% policy, so the test does not depend on what having no
    // policy means (DEC-001 makes that a full refund).
    zeroPolicyId = (
      await prisma.cancellationPolicy.create({
        data: {
          name: `No refund ${runId}`,
          rules: { create: [{ hoursBeforeEvent: 0, refundPercent: 0 }] },
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.refund.deleteMany({
      where: { payment: { invoiceId: { in: invoiceIds } } },
    });
    await prisma.payment.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await prisma.eventAssetTransaction.deleteMany({
      where: { eventId: { in: eventIds } },
    });
    await prisma.booking.deleteMany({ where: { eventId: { in: eventIds } } });
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.asset.deleteMany({ where: { id: { in: assetIds } } });
    await prisma.cancellationRule.deleteMany({
      where: { policyId: zeroPolicyId },
    });
    await prisma.cancellationPolicy.deleteMany({
      where: { id: zeroPolicyId },
    });
    await prisma.user.deleteMany({
      where: { id: { in: [clientId, providerId] } },
    });
  });

  /**
   * An event a month out with one gear line (a 0% cancellation policy), a confirmed booking with a ticket, and a completed one.
   */
  async function setup(paid: boolean, direct = false) {
    const start = new Date(Date.now() + 30 * 86_400_000);
    const end = new Date(start.getTime() + 4 * 3_600_000);
    const event = await prisma.event.create({
      data: {
        clientId,
        organizerId: clientId,
        name: "Cancel me",
        description: "desc",
        eventCategory: "corporate",
        startAt: start,
        endAt: end,
        guestCount: 2,
        totalAmount: 1000,
      },
    });
    eventIds.push(event.id);
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: clientId,
        guestCount: 2,
        totalAmount: 1000,
        status: paid ? "confirmed" : "pending",
        ticketCode: `TKT-${runId}-${eventIds.length}`,
        startAt: start,
        endAt: end,
      },
    });
    const done = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: clientId,
        guestCount: 1,
        totalAmount: 0,
        status: "completed",
        startAt: start,
        endAt: end,
      },
    });
    const asset = await prisma.asset.create({
      data: {
        ownerId: providerId,
        category: "equipment",
        name: `Cancel asset ${runId}-${eventIds.length}`,
        description: "desc",
        quantity: 1,
        price: 1000,
        billingRate: "daily",
        status: "available",
        cancellationPolicyId: zeroPolicyId,
      },
    });
    assetIds.push(asset.id);
    const line = await prisma.eventAssetTransaction.create({
      data: {
        eventId: event.id,
        bookingId: booking.id,
        providerId,
        assetId: asset.id,
        quantity: 1,
        agreedPrice: 1000,
        status: "approved",
      },
    });
    let invoiceId: string | undefined;
    if (paid && direct) {
      // Paid by PaymentIntent: the booking's own invoice, not the lines'.
      const invoice = await InvoiceSvc.createInvoice({
        payerId: clientId,
        items: [
          {
            amount: 1000,
            description: "Booking",
            sourceType: "booking" as never,
            sourceId: booking.id,
          },
        ],
      });
      invoiceId = invoice.id;
      invoiceIds.push(invoice.id);
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { status: "paid" },
      });
      await prisma.payment.create({
        data: {
          invoiceId: invoice.id,
          amount: 1000,
          method: "stripe",
          status: "paid",
          providerReference: `pi_test_direct_${runId}_${eventIds.length}`,
        },
      });
    } else if (paid) {
      const invoice = await InvoiceSvc.createInvoice({
        payerId: clientId,
        items: [
          {
            amount: 1000,
            description: "Gear",
            sourceType: "event_asset_transaction" as never,
            sourceId: line.id,
          },
        ],
      });
      invoiceId = invoice.id;
      invoiceIds.push(invoice.id);
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { status: "paid" },
      });
      await prisma.payment.create({
        data: {
          invoiceId: invoice.id,
          amount: 1000,
          method: "card",
          status: "paid",
          providerReference: `pi_test_${runId}_${eventIds.length}`,
        },
      });
    }
    return {
      eventId: event.id,
      bookingId: booking.id,
      doneId: done.id,
      invoiceId,
    };
  }

  const statusOf = async (id: string) =>
    (await prisma.booking.findUniqueOrThrow({ where: { id } })).status;

  it("cancels a paid event's confirmed booking, keeps a completed one, and leaves a 0% refund invoice paid", async () => {
    const { eventId, bookingId, doneId, invoiceId } = await setup(true);
    notificationCreate.mockClear();

    const { totalRefunded } = await EventCheckoutSvc.cancelEvent(
      eventId,
      clientId,
    );

    expect(totalRefunded).toBe(0);
    expect(refundsCreate).not.toHaveBeenCalled();
    expect(await statusOf(bookingId)).toBe("cancelled");
    expect(await statusOf(doneId)).toBe("completed");
    const invoice = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoiceId },
    });
    expect(invoice.status).toBe("paid");
    expect(notificationCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: clientId,
        type: "event_cancelled",
        metadata: { link: "/booking" },
      }),
    );
  });

  it("cancels a booking paid on its own invoice through the refunding cancellation", async () => {
    const { eventId, bookingId } = await setup(true, true);
    const cancelWithRefunds = vi.spyOn(BookingSvc, "cancelWithRefunds");

    await EventCheckoutSvc.cancelEvent(eventId, clientId);

    // Its owner's own cancellation runs, so the policy refund is issued
    // instead of the booking being cancelled with the money kept.
    expect(cancelWithRefunds).toHaveBeenCalledWith(bookingId, clientId);
    expect(await statusOf(bookingId)).toBe("cancelled");
    cancelWithRefunds.mockRestore();
  });

  it("cancels the booking of an event that was never paid", async () => {
    const { eventId, bookingId } = await setup(false);
    await EventCheckoutSvc.cancelEvent(eventId, clientId);
    expect(await statusOf(bookingId)).toBe("cancelled");
  });

  it("takes the booking of an unpaid event before its lines (api#930)", async () => {
    const { eventId, bookingId } = await setup(false);
    expect(
      await takesBookingBeforeLines(bookingId, () =>
        EventCheckoutSvc.cancelEvent(eventId, clientId),
      ),
    ).toBe(true);
    expect(await statusOf(bookingId)).toBe("cancelled");
  });

  it("refuses the door for a cancelled event even if its booking stayed confirmed", () => {
    const now = Date.now();
    const booking = {
      status: "confirmed",
      startAt: new Date(now),
      endAt: new Date(now + 3_600_000),
    };
    expect(() => assertDoorOpen(booking)).not.toThrow();
    expect(() =>
      assertDoorOpen({ ...booking, event: { eventStatus: "cancelled" } }),
    ).toThrow(/event was cancelled/);
  });
});
