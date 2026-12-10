import { describe, it, expect, vi, beforeEach } from "vitest";
import { InvoiceSourceType, PaymentStatus } from "@prisma/client";

/**
 * api#663 (audit INT-02): a booking's payments are found on every invoice
 * that bills it, its own (`booking` item) and the event checkout's ("Pay
 * Now", `event_*_transaction` items). Looking at the `booking` invoice alone
 * missed a Pay Now payment, so cancelling refunded nothing.
 */

const db = vi.hoisted(() => ({
  venueLines: vi.fn(),
  assetLines: vi.fn(),
  serviceLines: vi.fn(),
  invoiceItems: vi.fn(),
  payments: vi.fn(),
}));

vi.mock("../src/utils/prisma", () => ({
  prisma: {
    eventVenueTransaction: { findMany: db.venueLines },
    eventAssetTransaction: { findMany: db.assetLines },
    eventServiceTransaction: { findMany: db.serviceLines },
    invoiceItem: { findMany: db.invoiceItems, findFirst: vi.fn() },
    payment: { findMany: db.payments },
  },
}));

import PaymentRepo from "../src/modules/payment/payment.repository";

const paid = {
  id: "pay-1",
  invoiceId: "inv-checkout",
  status: PaymentStatus.paid,
};

beforeEach(() => {
  vi.clearAllMocks();
  db.venueLines.mockResolvedValue([]);
  db.assetLines.mockResolvedValue([]);
  db.serviceLines.mockResolvedValue([]);
  db.invoiceItems.mockResolvedValue([]);
  db.payments.mockResolvedValue([]);
});

describe("PaymentRepo.getBookingPayments (api#663)", () => {
  it("finds a Pay Now payment billed on the booking's venue, gear and service lines", async () => {
    db.venueLines.mockResolvedValue([{ id: "vt-1" }]);
    db.assetLines.mockResolvedValue([{ id: "at-1" }]);
    db.serviceLines.mockResolvedValue([{ id: "st-1" }]);
    db.invoiceItems.mockResolvedValue([{ invoiceId: "inv-checkout" }]);
    db.payments.mockResolvedValue([paid]);

    await expect(PaymentRepo.getBookingPayments("b1")).resolves.toEqual([paid]);

    const { OR } = db.invoiceItems.mock.calls[0][0].where;
    expect(OR).toEqual(
      expect.arrayContaining([
        { sourceType: InvoiceSourceType.booking, sourceId: "b1" },
        {
          sourceType: InvoiceSourceType.event_venue_transaction,
          sourceId: { in: ["vt-1"] },
        },
        {
          sourceType: InvoiceSourceType.event_asset_transaction,
          sourceId: { in: ["at-1"] },
        },
        {
          sourceType: InvoiceSourceType.event_service_transaction,
          sourceId: { in: ["st-1"] },
        },
      ]),
    );
    expect(db.payments.mock.calls[0][0].where).toEqual({
      invoiceId: { in: ["inv-checkout"] },
    });
  });

  it("still finds a payment on the booking's own invoice", async () => {
    db.invoiceItems.mockResolvedValue([{ invoiceId: "inv-booking" }]);
    db.payments.mockResolvedValue([{ ...paid, invoiceId: "inv-booking" }]);

    const payments = await PaymentRepo.getBookingPayments("b1");

    expect(payments).toHaveLength(1);
    expect(db.payments.mock.calls[0][0].where).toEqual({
      invoiceId: { in: ["inv-booking"] },
    });
  });

  it("reads both invoices when a booking has its own and a checkout one", async () => {
    db.venueLines.mockResolvedValue([{ id: "vt-1" }]);
    db.invoiceItems.mockResolvedValue([
      { invoiceId: "inv-booking" },
      { invoiceId: "inv-checkout" },
    ]);

    await PaymentRepo.getBookingPayments("b1");

    expect(db.payments.mock.calls[0][0].where).toEqual({
      invoiceId: { in: ["inv-booking", "inv-checkout"] },
    });
  });

  it("returns nothing, without a payment query, when no invoice bills the booking", async () => {
    await expect(PaymentRepo.getBookingPayments("b1")).resolves.toEqual([]);
    expect(db.payments).not.toHaveBeenCalled();
  });
});

describe("PaymentRepo.getAllPayments filtered by booking (api#663)", () => {
  it("includes the checkout invoice's payments", async () => {
    db.venueLines.mockResolvedValue([{ id: "vt-1" }]);
    db.invoiceItems.mockResolvedValue([{ invoiceId: "inv-checkout" }]);
    db.payments.mockResolvedValue([paid]);

    await expect(
      PaymentRepo.getAllPayments({ bookingId: "b1" }),
    ).resolves.toEqual([paid]);
    expect(db.payments.mock.calls[0][0].where).toMatchObject({
      invoiceId: { in: ["inv-checkout"] },
    });
  });

  it("returns nothing when no invoice bills the booking", async () => {
    await expect(
      PaymentRepo.getAllPayments({ bookingId: "b1" }),
    ).resolves.toEqual([]);
    expect(db.payments).not.toHaveBeenCalled();
  });
});
