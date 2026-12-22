import { describe, it, expect, vi, beforeEach } from "vitest";

const { schedule, sweep } = vi.hoisted(() => ({
  schedule: vi.fn(),
  sweep: vi.fn(),
}));
vi.mock("node-cron", () => ({ default: { schedule } }));
vi.mock("../src/modules/payment/payment.service", () => ({
  default: { sweepExpiredPayments: sweep },
}));

import { scheduleUnpaidBookingSweep } from "../src/jobs/unpaid-booking-sweep.job";

/**
 * Unpaid bookings lapse on a schedule, not only when someone reads a booking
 * or a payment (api#863).
 */
describe("the unpaid booking sweep job", () => {
  beforeEach(() => {
    schedule.mockReset();
    sweep.mockReset();
  });

  const tick = () => {
    scheduleUnpaidBookingSweep();
    expect(schedule).toHaveBeenCalledTimes(1);
    const [when, run] = schedule.mock.calls[0];
    return { when, run: run as () => void };
  };

  it("runs the sweep every 5 minutes", () => {
    sweep.mockResolvedValue(0);
    const { when, run } = tick();
    expect(when).toBe("*/5 * * * *");
    run();
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("logs a failed sweep instead of throwing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    sweep.mockRejectedValue(new Error("db down"));
    const { run } = tick();
    expect(() => run()).not.toThrow();
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    log.mockRestore();
  });
});
