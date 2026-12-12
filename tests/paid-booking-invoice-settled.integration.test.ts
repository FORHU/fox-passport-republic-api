import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { prisma } from "../src/utils/prisma";
import PaymentRepo from "../src/modules/payment/payment.repository";
import InvoiceSvc from "../src/modules/payment/invoice.service";

/**
 * api#705: a paid booking must not keep a `pending` invoice — on the
 * PaymentIntent path (the payment is settled in place) and on the event
 * checkout path (a second invoice is paid and the placeholder superseded).
 */
describe("Paid booking invoices are settled (api#705)", () => {
  const runId = Math.random().toString(36).substring(7);
  let payerId: string;
  let eventId: string;
  const bookingIds: string[] = [];
  const invoiceIds: string[] = [];

  beforeAll(async () => {
    payerId = (
      await prisma.user.create({
        data: {
          email: `paid_invoice_${runId}@test.com`,
          password: "pw",
          name: "Payer",
        },
      })
    ).id;
    eventId = (
      await prisma.event.create({
        data: {
          clientId: payerId,
          organizerId: payerId,
          name: "Paid invoice test",
          description: "desc",
          eventCategory: "corporate",
          startAt: new Date(),
          endAt: new Date(),
          guestCount: 1,
          totalAmount: 1000,
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.payment.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
    await prisma.event.delete({ where: { id: eventId } });
    await prisma.user.delete({ where: { id: payerId } });
  });

  async function booking() {
    const b = await prisma.booking.create({
      data: {
        eventId,
        userId: payerId,
        guestCount: 1,
        totalAmount: 1000,
        startAt: new Date(),
        endAt: new Date(),
      },
    });
    bookingIds.push(b.id);
    return b.id;
  }

  /** An invoice billing [bookingId] through a `booking` item. */
  async function invoiceFor(bookingId: string, amount = 1000) {
    const invoice = await InvoiceSvc.createInvoice({
      payerId,
      items: [
        {
          amount,
          description: "Booking",
          sourceType: "booking" as never,
          sourceId: bookingId,
        },
      ],
    });
    invoiceIds.push(invoice.id);
    return prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } });
  }

  /** The event checkout's own invoice: it bills the booking's lines. */
  async function checkoutInvoiceFor(status: "pending" | "paid" = "paid") {
    const inv = await prisma.invoice.create({
      data: {
        payerId,
        subtotalAmount: 1000,
        grossAmount: 1000,
        status,
        items: {
          create: {
            amount: 1000,
            description: "Venue",
            sourceType: "event_venue_transaction",
            sourceId: `evt_line_${Math.random().toString(36).slice(2)}`,
          },
        },
      },
    });
    invoiceIds.push(inv.id);
    return inv;
  }

  const pay = (invoiceId: string, amount: number, status = "pending") =>
    prisma.payment.create({
      data: {
        invoiceId,
        amount,
        method: "stripe",
        status: status as never,
        providerReference: `pi_test_${Math.random().toString(36).slice(2)}`,
      },
    });

  const statusOf = async (id: string) =>
    (await prisma.invoice.findUniqueOrThrow({ where: { id } })).status;

  it("marks the invoice paid when its payment is settled (PaymentIntent path)", async () => {
    const inv = await invoiceFor(await booking());
    const p = await pay(inv.id, Number(inv.grossAmount));
    await PaymentRepo.updatePayment(p.id, {
      paymentStatus: "paid",
      paidAt: new Date(),
    });
    expect(await statusOf(inv.id)).toBe("paid");
    // A redelivery changes nothing.
    await PaymentRepo.updatePayment(p.id, { paymentStatus: "paid" });
    expect(await statusOf(inv.id)).toBe("paid");
  });

  it("leaves the invoice open while paid payments do not cover it", async () => {
    const inv = await invoiceFor(await booking());
    const p = await pay(inv.id, Number(inv.grossAmount) / 2);
    await PaymentRepo.updatePayment(p.id, { paymentStatus: "paid" });
    expect(await statusOf(inv.id)).toBe("pending");
    const rest = await pay(inv.id, Number(inv.grossAmount) / 2);
    await PaymentRepo.updatePayment(rest.id, { paymentStatus: "paid" });
    expect(await statusOf(inv.id)).toBe("paid");
  });

  it("marks the invoice paid when a payment is recorded already paid", async () => {
    const bookingId = await booking();
    const inv = await invoiceFor(bookingId);
    await PaymentRepo.createPayment({
      bookingId,
      amount: Number(inv.grossAmount),
      currency: "PHP",
      method: "stripe",
      paymentStatus: "paid",
      transactionId: `pi_test_direct_${runId}`,
    } as never);
    expect(await statusOf(inv.id)).toBe("paid");
  });

  it("never moves a refunded or cancelled invoice back to paid", async () => {
    const inv = await invoiceFor(await booking());
    await prisma.invoice.update({
      where: { id: inv.id },
      data: { status: "refunded" },
    });
    const p = await pay(inv.id, Number(inv.grossAmount));
    await PaymentRepo.updatePayment(p.id, { paymentStatus: "paid" });
    expect(await statusOf(inv.id)).toBe("refunded");
  });

  it("supersedes the placeholder invoice once an event checkout invoice is paid", async () => {
    const bookingId = await booking();
    const placeholder = await invoiceFor(bookingId);
    const open = await pay(placeholder.id, Number(placeholder.grossAmount));
    const checkout = await checkoutInvoiceFor();

    expect(
      await PaymentRepo.retireSupersededBookingInvoices(bookingId, checkout.id),
    ).toBe(1);
    expect(await statusOf(placeholder.id)).toBe("cancelled");
    expect(await statusOf(checkout.id)).toBe("paid");
    expect(
      (await prisma.payment.findUniqueOrThrow({ where: { id: open.id } }))
        .status,
    ).toBe("cancelled");
    // Idempotent: a redelivered webhook finds nothing left to retire.
    expect(
      await PaymentRepo.retireSupersededBookingInvoices(bookingId, checkout.id),
    ).toBe(0);
  });

  it("does not retire a placeholder that money was paid against", async () => {
    const bookingId = await booking();
    const placeholder = await invoiceFor(bookingId, 2000);
    await pay(placeholder.id, 500, "paid");
    const checkout = await checkoutInvoiceFor();
    expect(
      await PaymentRepo.retireSupersededBookingInvoices(bookingId, checkout.id),
    ).toBe(0);
    expect(await statusOf(placeholder.id)).toBe("pending");
  });
});
