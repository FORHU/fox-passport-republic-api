import { afterEach, expect, it, vi } from "vitest";
import "./setup";
import BookingController from "../src/modules/booking/booking.controller";
import BookingSvc from "../src/modules/booking/booking.service";
import { paidTooLate } from "../src/modules/refund/late-payment.service";

afterEach(() => vi.restoreAllMocks());

const confirm = async (error: Error) => {
  vi.spyOn(BookingSvc, "confirmPayment").mockRejectedValue(error);
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };
  await BookingController.confirmBooking(
    {
      params: { id: "b1" },
      body: { amount: 100, method: "stripe", transactionId: "pi_1" },
      user: { userId: "u1" },
    } as never,
    res as never,
  );
  return {
    status: res.status.mock.calls[0][0],
    body: res.json.mock.calls[0][0],
  };
};

it("names a payment that came too late, so the app doesn't show it as booked", async () => {
  expect(await confirm(paidTooLate())).toMatchObject({
    status: 409,
    body: { success: false, code: "PAID_AFTER_CANCELLATION" },
  });
});

it("answers any other refusal as before", async () => {
  expect(await confirm(new Error("Not paid"))).toEqual({
    status: 400,
    body: { success: false, message: "Not paid" },
  });
});
