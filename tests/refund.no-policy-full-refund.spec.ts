import { describe, it, expect } from "vitest";
import RefundSvc from "../src/modules/refund/refund.service";

/**
 * DEC-001 (owner, 2026-12-12): a booking whose listing has no cancellation
 * policy is refunded in full when cancelled before it starts. A policy the
 * customer accepted still decides, including its 0% rules.
 */
describe("RefundSvc.computeRefund — no policy means a full refund (DEC-001)", () => {
  const now = new Date("2027-01-01T00:00:00Z");
  const inDays = (d: number) => new Date(now.getTime() + d * 86_400_000);

  it("refunds 100% with no policy, ten months ahead", () => {
    const r = RefundSvc.computeRefund(inDays(300), null, now);
    expect(r.refundPercent).toBe(100);
    expect(r.matchedRule).toBeNull();
    expect(r.reason).toMatch(/No cancellation policy — full refund/);
  });

  it("treats a policy with no rules as no policy", () => {
    expect(
      RefundSvc.computeRefund(inDays(1), { rules: [] }, now).refundPercent,
    ).toBe(100);
  });

  it("refunds nothing automatically once the booking has started", () => {
    const r = RefundSvc.computeRefund(inDays(-0.01), null, now);
    expect(r.refundPercent).toBe(0);
    expect(r.reason).toMatch(/already started/);
  });

  it("still applies the accepted policy, including a 0% window", () => {
    const policy = {
      rules: [
        { hoursBeforeEvent: 168, refundPercent: 100 },
        { hoursBeforeEvent: 24, refundPercent: 50 },
      ],
    };
    expect(RefundSvc.computeRefund(inDays(10), policy, now).refundPercent).toBe(
      100,
    );
    expect(RefundSvc.computeRefund(inDays(2), policy, now).refundPercent).toBe(
      50,
    );
    const late = RefundSvc.computeRefund(inDays(0.5), policy, now);
    expect(late.refundPercent).toBe(0);
    expect(late.reason).toMatch(/Too close to the start/);
  });
});
