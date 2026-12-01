import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock the DB-backed repo and the Stripe-backed services so this unit test
// needs no live database or Stripe credentials.
vi.mock("../src/modules/booking/booking.repository", () => ({
  default: {
    findById: vi.fn(),
    checkIn: vi.fn(),
  },
}));

vi.mock("../src/modules/payout/payout.service", () => ({
  default: { createPayoutsForEventBooking: vi.fn() },
}));

vi.mock("../src/modules/payment/payment.service", () => ({
  default: class {},
}));

import BookingSvc from "../src/modules/booking/booking.service";
import BookingRepo from "../src/modules/booking/booking.repository";

describe("BookingSvc.checkInAndSettle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("settles a confirmed booking and triggers the payout", async () => {
    const confirmed = {
      id: "b1",
      status: "confirmed",
      checkedIn: false,
      event: { organizerId: "host1" },
    };
    const settled = {
      ...confirmed,
      status: "completed",
      checkedIn: true,
    };
    (BookingRepo.findById as any)
      .mockResolvedValueOnce(confirmed)
      .mockResolvedValueOnce(settled);
    (BookingRepo.checkIn as any).mockResolvedValue(true);
    const after = vi
      .spyOn(BookingSvc as any, "afterStatusChange")
      .mockResolvedValue(undefined as never);

    const result = await BookingSvc.checkInAndSettle("b1", "host1");

    expect(BookingRepo.checkIn).toHaveBeenCalledWith("b1");
    expect(after).toHaveBeenCalledWith(confirmed, "completed");
    expect(result.payoutTriggered).toBe(true);
  });

  it("rejects a scanner who is not the host", async () => {
    (BookingRepo.findById as any).mockResolvedValue({
      id: "b1",
      status: "confirmed",
      event: { organizerId: "host1" },
    });

    await expect(
      BookingSvc.checkInAndSettle("b1", "someone-else"),
    ).rejects.toThrow(/not the host/);
  });

  it("rejects an unpaid (pending) booking", async () => {
    (BookingRepo.findById as any).mockResolvedValue({
      id: "b1",
      status: "pending",
      event: { organizerId: "host1" },
    });

    await expect(BookingSvc.checkInAndSettle("b1", "host1")).rejects.toThrow(
      /not confirmed\/paid/,
    );
  });

  it("rejects a cancelled booking", async () => {
    (BookingRepo.findById as any).mockResolvedValue({
      id: "b1",
      status: "cancelled",
      event: { organizerId: "host1" },
    });

    await expect(BookingSvc.checkInAndSettle("b1", "host1")).rejects.toThrow(
      /not confirmed\/paid/,
    );
  });

  it("pays out nothing when another check-in settled it first", async () => {
    const booking = {
      id: "b1",
      status: "confirmed",
      event: { organizerId: "host1" },
    };
    (BookingRepo.findById as any)
      .mockResolvedValueOnce(booking)
      .mockResolvedValueOnce({ ...booking, status: "completed" });
    (BookingRepo.checkIn as any).mockResolvedValue(false);
    const after = vi.spyOn(BookingSvc as any, "afterStatusChange");

    const result = await BookingSvc.checkInAndSettle("b1", "host1");

    expect(after).not.toHaveBeenCalled();
    expect(result.payoutTriggered).toBe(false);
  });

  it("is idempotent for an already completed booking", async () => {
    (BookingRepo.findById as any).mockResolvedValue({
      id: "b1",
      status: "completed",
      event: { organizerId: "host1" },
    });
    const after = vi.spyOn(BookingSvc as any, "afterStatusChange");

    const result = await BookingSvc.checkInAndSettle("b1", "host1");

    expect(after).not.toHaveBeenCalled();
    expect(result.payoutTriggered).toBe(false);
    expect(result.alreadySettled).toBe(true);
  });
});
