import { describe, it, expect, vi } from "vitest";
import PayoutSvc from "../src/modules/payout/payout.service";

/**
 * api#537: an investor's revenue share counts only after the target's owner
 * accepted it. The database is passed in, so the rule is checked on the query
 * itself, with no database.
 */
describe("PayoutSvc.resolveInvestorSplit", () => {
  const dbReturning = (
    rows: { partnerId: string; revenueSharePercent: number }[],
  ) => {
    const findMany = vi.fn(async () => rows);
    return { db: { partnerInvestment: { findMany } } as never, findMany };
  };

  it("asks only for investments the owner accepted", async () => {
    const { db, findMany } = dbReturning([]);
    await PayoutSvc.resolveInvestorSplit(db, 1000, { targetVenueId: "v1" });

    const calls = findMany.mock.calls as unknown as [
      { where: Record<string, unknown> },
    ][];
    expect(calls[0][0].where).toMatchObject({
      targetVenueId: "v1",
      status: "active",
      ownerAcceptedAt: { not: null },
    });
  });

  it("counts a withdrawn share only for a booking paid before it ends (api#630)", async () => {
    const { db, findMany } = dbReturning([]);
    const paidAt = new Date("2026-12-01T00:00:00Z");
    await PayoutSvc.resolveInvestorSplit(
      db,
      1000,
      { targetVenueId: "v1" },
      paidAt,
    );

    const calls = findMany.mock.calls as unknown as [
      { where: Record<string, unknown> },
    ][];
    expect(calls[0][0].where.OR).toEqual([
      { shareEndsAt: null },
      { shareEndsAt: { gt: paidAt } },
    ]);
  });

  it("leaves the owner the whole amount when nothing is accepted", async () => {
    const { db } = dbReturning([]);
    const result = await PayoutSvc.resolveInvestorSplit(db, 1000, {
      targetEventId: "e1",
    });
    expect(result).toEqual({ ownerAmount: 1000, investorCuts: [] });
  });

  it("adds up the shares of an investor with several investments (api#955)", async () => {
    const { db } = dbReturning([
      { partnerId: "a", revenueSharePercent: 10 },
      { partnerId: "b", revenueSharePercent: 5 },
      { partnerId: "a", revenueSharePercent: 15 },
    ]);
    const result = await PayoutSvc.resolveInvestorSplit(db, 1000, {
      targetVenueId: "v1",
    });
    expect(result).toEqual({
      ownerAmount: 700,
      investorCuts: [
        { partnerId: "a", amount: 250 },
        { partnerId: "b", amount: 50 },
      ],
    });
  });

  it.each([
    // Half of 100.05 is 50.025: rounded by themselves, both became 50.03.
    [100.05, "PHP", [50], 50.03, [50.02]],
    [100, "PHP", [33.33, 33.33, 33.34], 0, [33.33, 33.33, 33.34]],
    [0.05, "PHP", [30, 30, 30], 0.02, [0.01, 0.01, 0.01]],
    [101, "JPY", [50], 51, [50]],
  ])(
    "shares %s %s without paying more than it",
    async (whole, currency, percents, owner, cuts) => {
      const { db } = dbReturning(
        percents.map((p, i) => ({
          partnerId: `p${i}`,
          revenueSharePercent: p,
        })),
      );
      const result = await PayoutSvc.resolveInvestorSplit(
        db,
        whole,
        { targetVenueId: "v1" },
        new Date(),
        currency,
      );
      expect(result.ownerAmount).toBe(owner);
      expect(result.investorCuts.map((c) => c.amount)).toEqual(cuts);
    },
  );

  it("cuts accepted shares from the owner's amount, capped at 100%", async () => {
    const { db } = dbReturning([
      { partnerId: "a", revenueSharePercent: 70 },
      { partnerId: "b", revenueSharePercent: 50 },
    ]);
    const result = await PayoutSvc.resolveInvestorSplit(db, 1000, {
      targetVenueId: "v1",
    });
    expect(result.investorCuts).toEqual([
      { partnerId: "a", amount: 700 },
      { partnerId: "b", amount: 300 },
    ]);
    expect(result.ownerAmount).toBe(0);
  });
});
