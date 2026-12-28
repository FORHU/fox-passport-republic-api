import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ItemBookingStatus, Prisma } from "@prisma/client";

/**
 * api#666 (audit INT-03): Stripe's `payment_intent.succeeded` for a gear or
 * service booking settles it the way its success page does, so a payment
 * whose page never loaded is still applied. Before, the id was looked up as
 * an event booking, "not found", and the booking stayed unpaid.
 */

const m = vi.hoisted(() => ({
  verify: vi.fn(),
  upsert: vi.fn(),
  email: vi.fn(),
}));

// Covered in tests/late-payment.integration.test.ts (api#964).
vi.mock("../../src/modules/refund/late-payment.service", async (original) => ({
  ...(await original<object>()),
  default: {
    giveBack: vi.fn(async () => false),
    giveBackItem: vi.fn(async () => false),
  },
}));

vi.mock("../../src/infrastructure/socket/invalidate", () => ({
  announceToAdmins: vi.fn(),
  announceToUser: vi.fn(),
}));
vi.mock("../../src/modules/payment/item-payment", () => ({
  verifyItemPayment: m.verify,
}));
vi.mock("../../src/utils/emails/confirmation", () => ({
  sendBookingConfirmationEmail: m.email,
}));

import PaymentSvc from "../../src/modules/payment/payment.service";
import PayableRepo from "../../src/modules/payment/payable.repository";
import PaymentRepo from "../../src/modules/payment/payment.repository";
import BookingRepo from "../../src/modules/booking/booking.repository";
import AssetBookingSvc from "../../src/modules/asset-booking/asset-booking.service";
import AssetBookingRepo from "../../src/modules/asset-booking/asset-booking.repository";
import ServiceBookingSvc from "../../src/modules/service-booking/service-booking.service";
import ServiceBookingRepo from "../../src/modules/service-booking/service-booking.repository";
import { prisma } from "../../src/utils/prisma";
import { AppError } from "../../src/utils/errors";

const PI = {
  id: "pi_item_1",
  amount: 150000,
  currency: "php",
  metadata: { bookingId: "item_1" },
} as any;
const settle = () => (PaymentSvc as any).settleSucceededIntent(PI);

const payable = (kind: "event" | "asset" | "service") =>
  vi.spyOn(PayableRepo, "find").mockResolvedValue({ kind } as never);

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("settleSucceededIntent for gear and service bookings (api#666)", () => {
  it("settles a gear booking through its own confirmation, as Stripe", async () => {
    payable("asset");
    const confirm = vi
      .spyOn(AssetBookingSvc, "confirmPayment")
      .mockResolvedValue({} as never);
    const eventPath = vi.spyOn(BookingRepo, "findPaymentContext");

    await settle();

    expect(confirm).toHaveBeenCalledWith("item_1", "pi_item_1", "stripe", null);
    expect(eventPath).not.toHaveBeenCalled();
  });

  it("settles a service booking through its own confirmation, as Stripe", async () => {
    payable("service");
    const confirm = vi
      .spyOn(ServiceBookingSvc, "confirmPayment")
      .mockResolvedValue({} as never);

    await settle();

    expect(confirm).toHaveBeenCalledWith("item_1", "pi_item_1", "stripe", null);
  });

  it("logs a payment that can't be applied for a person, and acknowledges it", async () => {
    payable("asset");
    vi.spyOn(AssetBookingSvc, "confirmPayment").mockRejectedValue(
      new AppError("Booking is cancelled", 409),
    );

    await expect(settle()).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("[PAYMENT-ATTENTION]"),
      expect.stringContaining("Booking is cancelled"),
    );
  });

  it("rethrows a failure a retry could fix, so Stripe delivers again", async () => {
    payable("service");
    vi.spyOn(ServiceBookingSvc, "confirmPayment").mockRejectedValue(
      new Error("connection lost"),
    );

    await expect(settle()).rejects.toThrow("connection lost");
  });

  it("still settles an event booking the event way", async () => {
    payable("event");
    const item = vi.spyOn(AssetBookingSvc, "confirmPayment");
    vi.spyOn(PaymentSvc, "intentShortfall").mockResolvedValue(null);
    const context = vi
      .spyOn(BookingRepo, "findPaymentContext")
      .mockResolvedValue(null as never);
    vi.spyOn(PaymentRepo, "getPaymentByTransactionId").mockResolvedValue(
      null as never,
    );
    vi.spyOn(PaymentSvc, "getBookingPayments").mockResolvedValue([] as never);
    vi.spyOn(PaymentSvc, "createPayment").mockResolvedValue({} as never);

    // The event path is pinned in settle-succeeded-intent.spec.ts; here it
    // only has to be the one taken.
    await settle().catch(() => undefined);

    expect(item).not.toHaveBeenCalled();
    expect(context).toHaveBeenCalledWith("item_1");
  });
});

const itemBooking = (over: Record<string, unknown> = {}) => ({
  id: "item_1",
  userId: "citizen1",
  status: ItemBookingStatus.pending,
  paymentStatus: "unpaid",
  paymentTransactionId: null,
  totalAmount: new Prisma.Decimal(1500),
  discountAmount: new Prisma.Decimal(0),
  voucherId: null,
  startDate: new Date("2027-01-10"),
  user: { email: null },
  asset: {
    name: "Speaker",
    ownerId: "owner1",
    currency: "PHP",
    country: "Philippines",
  },
  service: {
    name: "DJ",
    ownerId: "owner1",
    currency: "PHP",
    country: "Philippines",
  },
  ...over,
});

describe.each([
  ["gear", AssetBookingSvc, AssetBookingRepo],
  ["service", ServiceBookingSvc, ServiceBookingRepo],
] as const)(
  "%s confirmPayment as Stripe (requesterId null)",
  (_k, Svc, Repo) => {
    beforeEach(() => {
      vi.spyOn(prisma.payment, "upsert").mockImplementation(m.upsert as never);
    });

    it("checks with Stripe, records the payment and confirms, without a person", async () => {
      vi.spyOn(Repo, "findById").mockResolvedValue(itemBooking() as never);
      const confirmed = { ...itemBooking(), paymentStatus: "paid" };
      const confirm = vi
        .spyOn(Repo, "confirmPayment")
        .mockResolvedValue(confirmed as never);

      await expect(
        Svc.confirmPayment("item_1", "pi_item_1", "stripe", null),
      ).resolves.toBe(confirmed);

      expect(m.verify).toHaveBeenCalledTimes(1);
      expect(m.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ where: { providerReference: "pi_item_1" } }),
      );
      expect(confirm).toHaveBeenCalledWith("item_1", "pi_item_1", "stripe");
    });

    it("changes nothing when the success page already confirmed it", async () => {
      vi.spyOn(Repo, "findById").mockResolvedValue(
        itemBooking({
          paymentStatus: "paid",
          paymentTransactionId: "pi_item_1",
        }) as never,
      );
      const confirm = vi.spyOn(Repo, "confirmPayment");

      await Svc.confirmPayment("item_1", "pi_item_1", "stripe", null);

      expect(m.verify).not.toHaveBeenCalled();
      expect(m.upsert).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    });

    it("refuses a cancelled booking with an AppError, for a person", async () => {
      vi.spyOn(Repo, "findById").mockResolvedValue(
        itemBooking({ status: ItemBookingStatus.cancelled }) as never,
      );

      await expect(
        Svc.confirmPayment("item_1", "pi_item_1", "stripe", null),
      ).rejects.toBeInstanceOf(AppError);
      expect(m.upsert).not.toHaveBeenCalled();
    });

    // api#899: someone else is answered as if the booking didn't exist.
    it("still refuses someone else on the success page", async () => {
      vi.spyOn(Repo, "findById").mockResolvedValue(itemBooking() as never);

      await expect(
        Svc.confirmPayment("item_1", "pi_item_1", "stripe", "someone-else"),
      ).rejects.toThrow(/booking not found/);
    });
  },
);
