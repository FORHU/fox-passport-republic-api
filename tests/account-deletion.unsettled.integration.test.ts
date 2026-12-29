import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/utils/prisma";
import AccountDeletionSvc from "../src/modules/account-deletion/account-deletion.service";

/**
 * An account isn't deleted while money or a booking is still open (DEC-005),
 * whoever it is open for and whether or not the event is over (api#1008).
 */
const run = Math.random().toString(36).slice(2, 9);
const HOUR = 3_600_000;
const from = (hours: number) => new Date(Date.now() + hours * HOUR);
let organizer = "";
let supplier = "";
let guest = "";
let asset = "";
let event = "";
let booking = "";

const refused = async (userId: string) => {
  const e = await AccountDeletionSvc.assertDeletable(userId).then(
    () => null,
    (error: Error & { code?: string }) => error,
  );
  if (e) expect(e.code).toBe("ACCOUNT_HAS_OBLIGATIONS");
  return e?.message ?? null;
};
const setBooking = (data: object) =>
  prisma.booking.update({ where: { id: booking }, data });

beforeAll(async () => {
  const person = async (tag: string) =>
    (
      await prisma.user.create({
        data: { email: `unset-${tag}-${run}@example.com`, name: tag },
      })
    ).id;
  organizer = await person("organizer");
  supplier = await person("supplier");
  guest = await person("guest");
  asset = (
    await prisma.asset.create({
      data: {
        ownerId: supplier,
        name: `Unset ${run}`,
        description: "x",
        price: 1000,
        billingRate: "daily",
        category: "led_screens",
        quantity: 9,
      },
    })
  ).id;
  event = (
    await prisma.event.create({
      data: {
        clientId: guest,
        organizerId: organizer,
        name: "Unsettled",
        description: "x",
        eventCategory: "corporate",
        startAt: from(48),
        endAt: from(50),
        guestCount: 2,
        totalAmount: 1000,
      },
    })
  ).id;
  booking = (
    await prisma.booking.create({
      data: {
        eventId: event,
        userId: guest,
        guestCount: 1,
        totalAmount: 1000,
        status: "confirmed",
        startAt: from(48),
        endAt: from(50),
      },
    })
  ).id;
  await prisma.eventAssetTransaction.create({
    data: {
      eventId: event,
      bookingId: booking,
      assetId: asset,
      providerId: supplier,
      status: "approved",
      agreedPrice: 1000,
    },
  });
});

afterAll(async () => {
  await prisma.bookingProblem.deleteMany({ where: { bookingId: booking } });
  await prisma.eventAssetTransaction.deleteMany({ where: { eventId: event } });
  await prisma.booking.deleteMany({ where: { id: booking } });
  await prisma.event.deleteMany({ where: { id: event } });
  await prisma.asset.deleteMany({ where: { id: asset } });
  await prisma.user.deleteMany({
    where: { id: { in: [organizer, supplier, guest] } },
  });
});

describe("deleting an account with something unsettled (api#1008)", () => {
  it("refuses a supplier of a booked event", async () => {
    expect(await refused(supplier)).toContain(
      "1 bookings on events they supply",
    );
  });

  it("refuses its organizer and supplier after the end, until it is completed", async () => {
    await setBooking({ startAt: from(-5), endAt: from(-3) });
    expect(await refused(organizer)).toContain("bookings on events they run");
    expect(await refused(supplier)).toContain("bookings on events they supply");
    await setBooking({ status: "completed" });
    expect(await refused(organizer)).toBeNull();
    expect(await refused(supplier)).toBeNull();
  });

  it("doesn't count a past booking nobody paid for", async () => {
    await setBooking({ status: "pending" });
    expect(await refused(organizer)).toBeNull();
    expect(await refused(supplier)).toBeNull();
    await setBooking({ status: "completed" });
  });

  it("refuses everyone in an open problem report, until it is decided", async () => {
    const { id } = await prisma.bookingProblem.create({
      data: { bookingId: booking, reporterId: guest, details: "No gear" },
    });
    for (const who of [guest, organizer, supplier]) {
      expect(await refused(who)).toContain("1 open problem reports");
    }
    await prisma.bookingProblem.update({
      where: { id },
      data: {
        status: "dismissed",
        decision: "It was there",
        decidedById: organizer,
        decidedAt: new Date(),
      },
    });
    for (const who of [guest, organizer, supplier]) {
      expect(await refused(who)).toBeNull();
    }
  });

  it("refuses while a payout that failed is still owed", async () => {
    const { id } = await prisma.payout.create({
      data: {
        providerId: supplier,
        sourceType: "event_asset_transaction",
        sourceId: `unset-${run}`,
        allocationAmount: 1000,
        platformFeeAmount: 0,
        payoutAmount: 1000,
        status: "failed",
        failureReason: "not_onboarded",
      },
    });
    expect(await refused(supplier)).toContain("1 pending payouts");
    await prisma.payout.update({
      where: { id },
      data: { failureReason: "source_refunded" },
    });
    expect(await refused(supplier)).toBeNull();
    await prisma.payout.delete({ where: { id } });
  });

  it("refuses while a refund that failed is still owed", async () => {
    const { id } = await prisma.refund.create({
      data: { bookingId: booking, amount: 100, status: "failed" },
    });
    expect(await refused(guest)).toContain("1 pending refunds");
    await prisma.refund.update({
      where: { id },
      data: { status: "succeeded" },
    });
    expect(await refused(guest)).toBeNull();
    await prisma.refund.delete({ where: { id } });
  });

  it("refuses the payer and whoever was paid while the bank decides", async () => {
    const charge = `ch_unset_${run}`;
    const invoice = await prisma.invoice.create({
      data: { payerId: guest, subtotalAmount: 1000, grossAmount: 1000 },
    });
    const payment = await prisma.payment.create({
      data: {
        invoiceId: invoice.id,
        amount: 1000,
        method: "stripe",
        status: "paid",
      },
    });
    const payout = await prisma.payout.create({
      data: {
        providerId: supplier,
        sourceType: "event_asset_transaction",
        sourceId: `unset-cb-${run}`,
        allocationAmount: 1000,
        platformFeeAmount: 0,
        payoutAmount: 1000,
        status: "paid",
        sourceChargeId: charge,
      },
    });
    const { id } = await prisma.paymentDispute.create({
      data: {
        stripeDisputeId: `dp_unset_${run}`,
        stripeChargeId: charge,
        paymentId: payment.id,
        amount: 1000,
        currency: "php",
        reason: "fraudulent",
        status: "needs_response",
      },
    });
    expect(await refused(guest)).toContain("1 open bank disputes");
    expect(await refused(supplier)).toContain("1 open bank disputes");
    expect(await refused(organizer)).toBeNull();
    await prisma.paymentDispute.update({
      where: { id },
      data: { status: "lost" },
    });
    expect(await refused(guest)).toBeNull();
    expect(await refused(supplier)).toBeNull();
    await prisma.paymentDispute.delete({ where: { id } });
    await prisma.payout.delete({ where: { id: payout.id } });
    await prisma.payment.delete({ where: { id: payment.id } });
    await prisma.invoice.delete({ where: { id: invoice.id } });
  });

  it("refuses the Foxer in an open agreement dispute", async () => {
    const count = vi
      .spyOn(prisma.agreementDispute, "count")
      .mockResolvedValue(1);
    expect(await refused(supplier)).toContain("1 open agreement disputes");
    expect(count).toHaveBeenCalledWith({
      where: { foxerId: supplier, status: "open" },
    });
    count.mockRestore();
  });
});
