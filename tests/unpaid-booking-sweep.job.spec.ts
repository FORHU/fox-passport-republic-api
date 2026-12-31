import { describe, it, expect, vi, beforeEach } from "vitest";

const { schedule, sweep, gear, services } = vi.hoisted(() => ({
  schedule: vi.fn(),
  sweep: vi.fn(),
  gear: vi.fn(),
  services: vi.fn(),
}));
vi.mock("node-cron", () => ({ default: { schedule } }));
vi.mock("../src/modules/payment/payment.service", () => ({
  default: { sweepExpiredPayments: sweep },
}));
vi.mock("../src/modules/asset-booking/asset-booking.service", () => ({
  default: { lapseUnpaid: gear },
}));
vi.mock("../src/modules/service-booking/service-booking.service", () => ({
  default: { lapseUnpaid: services },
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
    gear.mockReset().mockResolvedValue(0);
    services.mockReset().mockResolvedValue(0);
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
    expect(gear).toHaveBeenCalledTimes(1);
    expect(services).toHaveBeenCalledTimes(1);
  });

  it("still frees gear and services when the event sweep fails", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    sweep.mockRejectedValue(new Error("db down"));
    tick().run();
    expect(gear).toHaveBeenCalledTimes(1);
    expect(services).toHaveBeenCalledTimes(1);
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
