import { describe, it, expect, vi, beforeEach } from "vitest";

const { schedule, sweep } = vi.hoisted(() => ({
  schedule: vi.fn(),
  sweep: vi.fn(),
}));
vi.mock("node-cron", () => ({ default: { schedule } }));
vi.mock("../src/modules/waitlist/waitlist.service", () => ({
  default: { sweep },
}));

import { scheduleWaitlistHoldSweep } from "../src/jobs/waitlist-hold.job";

/**
 * Held waitlist spots pass on, and freed spots are offered, on a schedule
 * (api#865).
 */
describe("the waitlist hold job", () => {
  beforeEach(() => {
    schedule.mockReset();
    sweep.mockReset();
  });

  const tick = () => {
    scheduleWaitlistHoldSweep();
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
