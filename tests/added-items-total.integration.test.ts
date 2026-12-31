import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";

/**
 * An item added to an unpaid booking is part of what the customer pays, with
 * the commission and fees, from the moment it is added. Before, the booking
 * kept its old total: the customer paid that, and the added Supplier was still
 * paid out.
 */
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const BookingSvc = (await import("../src/modules/booking/booking.service"))
  .default;
const TransactionStatusSvc = (
  await import("../src/modules/transaction-status/transaction-status.service")
).default;
const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;
const PaymentRepo = (await import("../src/modules/payment/payment.repository"))
  .default;
const EventEditSvc = (
  await import("../src/modules/event-transaction/event-edit.service")
).default;

describe("an item added to an unpaid booking", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const category = `addtotal${run}`;
  let citizen = "";
  let host = "";
  let supplier = "";
  let day = 300;

  const person = async (tag: string) =>
    (
      await prisma.user.create({
        data: {
          email: `added_${tag}_${run}@test.com`,
          password: "pw",
          name: `Added ${tag}`,
        },
      })
    ).id;

  const gear = async (price = 1000) =>
    prisma.asset.create({
      data: {
        ownerId: supplier,
        category,
        name: `Speaker ${run} ${++day}`,
        description: "x",
        quantity: 5,
        price,
        billingRate: "daily",
        status: "available",
      },
    });

  /** A two-day package sold for 5,000 with a 10% commission, not paid yet. */
  const booked = async () => {
    const startAt = new Date(Date.now() + 86_400_000 * (day += 5));
    const endAt = new Date(startAt.getTime() + 2 * 86_400_000);
    const parts = {
      totalAmount: 5000,
      platformFeeAmount: 200,
      processingFeeAmount: 100,
      hostMarkupAmount: 400,
    };
    const event = await prisma.event.create({
      data: {
        clientId: citizen,
        organizerId: host,
        name: `Party ${run} ${day}`,
        description: "x",
        eventCategory: "corporate",
        startAt,
        endAt,
        guestCount: 10,
        commissionPct: 10,
        itemsTotal: 4300,
        ...parts,
      },
    });
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: citizen,
        guestCount: 10,
        totalAmount: 5000,
        hostMarkup: 400,
        platformFee: 200,
        processingFee: 100,
        status: "pending",
        startAt,
        endAt,
      },
    });
    await PaymentRepo.createPayment({
      bookingId: booking.id,
      amount: 5000,
      currency: "PHP",
      method: "pending",
      paymentType: "full",
      paymentStatus: "pending",
      transactionId: `TXN-${run}-${day}`,
    });
    return booking;
  };

  const add = async (bookingId: string, itemId: string, quantity = 1) =>
    (await BookingSvc.addAdHocItem({
      bookingId,
      userId: citizen,
      kind: "asset",
      itemId,
      quantity,
      idempotencyKey: `k-${Math.random()}`,
    })) as { id: string };

  const answer = (
    id: string,
    action: "confirm" | "reject" | "cancel" | "decline",
  ) =>
    prisma.$transaction((tx) =>
      TransactionStatusSvc.transition(tx, {
        id,
        kind: "asset",
        action,
        actorId: action === "cancel" ? citizen : supplier,
      }),
    );

  /** Everything stored about the price, as numbers. */
  const stored = async (bookingId: string) => {
    const b = await prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: { event: true },
    });
    const item = await prisma.invoiceItem.findFirstOrThrow({
      where: { sourceType: "booking", sourceId: bookingId },
      include: { invoice: { include: { payments: true } } },
    });
    const n = (d: Prisma.Decimal | null) => d?.toNumber();
    return {
      total: n(b.totalAmount),
      eventTotal: n(b.event.totalAmount),
      items: n(b.event.itemsTotal),
      commission: [n(b.hostMarkup), n(b.event.hostMarkupAmount)],
      platformFee: [n(b.platformFee), n(b.event.platformFeeAmount)],
      processingFee: [n(b.processingFee), n(b.event.processingFeeAmount)],
      invoice: n(item.invoice.grossAmount),
      pending: n(item.invoice.payments[0].amount),
    };
  };
  const BEFORE = {
    total: 5000,
    eventTotal: 5000,
    items: 4300,
    commission: [400, 400],
    platformFee: [200, 200],
    processingFee: [100, 100],
    invoice: 5000,
    pending: 5000,
  };
  // 2 days × 1,000 = 2,000, + 10% commission + 5% fee + 3% processing.
  const AFTER = {
    total: 7360,
    eventTotal: 7360,
    items: 6300,
    commission: [600, 600],
    platformFee: [300, 300],
    processingFee: [160, 160],
    invoice: 7360,
    pending: 7360,
  };

  beforeAll(async () => {
    citizen = await person("citizen");
    host = await person("host");
    supplier = await person("supplier");
  });

  afterAll(async () => {
    const users = { in: [citizen, host, supplier] };
    const events = (
      await prisma.event.findMany({
        where: { clientId: citizen },
        select: { id: true },
      })
    ).map((e) => e.id);
    const ofEvent = { where: { eventId: { in: events } } };
    await prisma.eventEditProposal.deleteMany(ofEvent);
    await prisma.eventAssetTransaction.deleteMany(ofEvent);
    await prisma.payment.deleteMany({ where: { invoice: { payerId: users } } });
    await prisma.invoiceItem.deleteMany({
      where: { invoice: { payerId: users } },
    });
    await prisma.invoice.deleteMany({ where: { payerId: users } });
    await prisma.booking.deleteMany(ofEvent);
    await prisma.event.deleteMany({ where: { id: { in: events } } });
    await prisma.asset.deleteMany({ where: { ownerId: supplier } });
    await prisma.user.deleteMany({ where: { id: users } });
  });

  it("raises what the customer pays by the item, its commission and its fees", async () => {
    const booking = await booked();
    await add(booking.id, (await gear()).id);
    expect(await stored(booking.id)).toEqual(AFTER);
  });

  it("shows before adding exactly what adding it costs", async () => {
    const booking = await booked();
    const item = await gear(333.33);
    const preview = await BookingSvc.previewAddedItems({
      bookingId: booking.id,
      userId: citizen,
      kind: "asset",
      itemIds: [item.id],
      quantity: 3,
    });
    expect(preview.totalAmount).toBe(5000);
    await add(booking.id, item.id, 3);
    expect((await stored(booking.id)).total).toBe(
      preview.items[0].newTotalAmount,
    );
  });

  it("charges FoxPassport's fee on an item added to a venue booked on its own", async () => {
    const booking = await booked();
    await prisma.event.update({
      where: { id: booking.eventId },
      data: { commissionPct: null },
    });
    const { id } = await add(booking.id, (await gear()).id);
    // 2,000 for the two days + 5%, and no commission or processing fee.
    expect(await stored(booking.id)).toMatchObject({
      total: 7100,
      items: 6300,
      commission: [400, 400],
      platformFee: [300, 300],
      processingFee: [100, 100],
      invoice: 7100,
      pending: 7100,
    });
    // Refused: all of it comes out again.
    await answer(id, "reject");
    expect(await stored(booking.id)).toEqual(BEFORE);
  });

  it("doesn't show another person's booking prices", async () => {
    const booking = await booked();
    await expect(
      BookingSvc.previewAddedItems({
        bookingId: booking.id,
        userId: host,
        kind: "asset",
        itemIds: [],
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("keeps the price once the Supplier confirms, and pays everyone from it", async () => {
    const booking = await booked();
    const line = await add(booking.id, (await gear()).id);
    await answer(line.id, "confirm");
    expect(await stored(booking.id)).toEqual(AFTER);
    const { dues } = await PayoutSvc.duesForBookings([booking.id]);
    const paidTo = (id: string) =>
      dues
        .filter((d) => d.providerId === id)
        .reduce((sum, d) => sum + d.amount.toNumber(), 0);
    expect(paidTo(supplier)).toBe(2000);
    expect(paidTo(host)).toBe(600);
  });

  it.each(["reject", "cancel"] as const)(
    "gives the old price back on %s before paying",
    async (action) => {
      const booking = await booked();
      const line = await add(booking.id, (await gear()).id);
      await answer(line.id, action);
      expect(await stored(booking.id)).toEqual(BEFORE);
    },
  );

  it("gives it back too when the customer removes a confirmed item", async () => {
    const booking = await booked();
    const line = await add(booking.id, (await gear()).id);
    await answer(line.id, "confirm");
    await answer(line.id, "cancel");
    expect(await stored(booking.id)).toEqual(BEFORE);
  });

  it("leaves a paid booking's total as it was paid", async () => {
    const booking = await booked();
    const line = await add(booking.id, (await gear()).id);
    await prisma.booking.update({
      where: { id: booking.id },
      data: { status: "confirmed" },
    });
    await answer(line.id, "reject");
    expect((await stored(booking.id)).total).toBe(7360);
  });

  it("charges a replacement in full once the item's Supplier dropped out", async () => {
    const booking = await booked();
    const line = await add(booking.id, (await gear()).id);
    await answer(line.id, "confirm");
    await answer(line.id, "decline");
    expect(await stored(booking.id)).toEqual(BEFORE);
    const other = await gear();
    const proposal = (await EventEditSvc.propose(host, {
      kind: "asset",
      transactionId: line.id,
      itemId: other.id,
    })) as { id: string; priceDelta: Prisma.Decimal };
    expect(proposal.priceDelta.toNumber()).toBe(2360);
    await EventEditSvc.accept(citizen, proposal.id);
    const now = await stored(booking.id);
    expect(now).toMatchObject({
      total: 7360,
      eventTotal: 7360,
      items: 6300,
      commission: [600, 600],
    });
  });
});
