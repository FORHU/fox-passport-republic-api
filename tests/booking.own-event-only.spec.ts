import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { BookingStatus, Prisma } from "@prisma/client";

/**
 * api#672 (audit SEC-01): booking an existing event by its id is for the
 * event's own client only, and a booking is never created `confirmed`.
 * Booking another person's event made you a confirmed guest of it (with the
 * `priority_access` perk), which revealed a private Place's address and let a
 * door check-in pay the Suppliers for an unpaid booking.
 */

vi.mock("../src/infrastructure/socket/invalidate", async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  return Object.fromEntries(Object.keys(real).map((k) => [k, vi.fn()]));
});

import BookingSvc from "../src/modules/booking/booking.service";
import BookingRepo from "../src/modules/booking/booking.repository";
import EventRequestRepo from "../src/modules/event-request/event-request.repository";
import PassportSvc from "../src/modules/passport/passport.service";
import PaymentSvc from "../src/modules/payment/payment.service";

const event = {
  id: "e1",
  clientId: "owner1",
  template: null,
  totalAmount: new Prisma.Decimal(5000),
  hostMarkupAmount: new Prisma.Decimal(0),
  platformFeeAmount: new Prisma.Decimal(250),
  processingFeeAmount: new Prisma.Decimal(0),
  startAt: new Date("2027-02-01T10:00:00Z"),
  endAt: new Date("2027-02-01T18:00:00Z"),
};

let create: ReturnType<typeof vi.fn>;
let payment: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.spyOn(
    BookingSvc as unknown as { requireVerifiedIdentity: () => Promise<void> },
    "requireVerifiedIdentity",
  ).mockResolvedValue();
  vi.spyOn(EventRequestRepo, "findById").mockResolvedValue(event as never);
  vi.spyOn(EventRequestRepo, "hasVenue").mockResolvedValue(true);
  vi.spyOn(PassportSvc, "hasPerk").mockResolvedValue(true);
  create = vi.fn(async (data: Record<string, unknown>) => ({
    id: "b1",
    status: BookingStatus.pending,
    ...data,
  }));
  vi.spyOn(BookingRepo, "create").mockImplementation(create as never);
  payment = vi
    .spyOn(PaymentSvc, "createPayment")
    .mockResolvedValue({} as never);
});
afterEach(() => vi.restoreAllMocks());

const book = (userId: string) =>
  BookingSvc.createBooking({ userId, eventId: "e1", guestCount: 2 } as never);

describe("booking an existing event (api#672)", () => {
  it("refuses another person's event and creates nothing", async () => {
    await expect(book("stranger1")).rejects.toMatchObject({ status: 403 });
    expect(create).not.toHaveBeenCalled();
    expect(payment).not.toHaveBeenCalled();
  });

  it("books your own event", async () => {
    await expect(book("owner1")).resolves.toMatchObject({ id: "b1" });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("leaves a priority_access holder's booking pending until it is paid", async () => {
    await book("owner1");
    expect(create.mock.calls[0][0]).not.toHaveProperty("status");
  });
});
