import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * api#608 (decision S3, 2026-12-04): removing the `investor` role revokes
 * Investor-only actions, never an accepted agreement's revenue share.
 *
 * - New investments and partnership proposals need the role.
 * - A revenue share the owner accepted keeps paying after the role goes.
 * - A Provider never gets Investor permissions from Provider status or a
 *   specialty: permissions come only from roles.
 */

const users = vi.hoisted(() => ({ findUserById: vi.fn() }));
const repo = vi.hoisted(() => ({
  createInvestment: vi.fn(),
  findTargetOwnerId: vi.fn(),
}));
vi.mock("../src/modules/users/users.repository", () => ({ default: users }));
vi.mock("../src/modules/investment/investment.repository", () => ({
  default: repo,
}));

import InvestmentSvc from "../src/modules/investment/investment.service";
import PayoutSvc from "../src/modules/payout/payout.service";
import { can } from "../src/types/permissions";

/** An Investor whose `investor` role an admin removed; still a Provider. */
const formerInvestor = {
  id: "inv-1",
  systemRole: "user",
  roleType: ["providerFoxer"],
  // Even a specialty row named like it grants nothing.
  foxerSpecializations: [{ roleType: "providerFoxer", category: "investor" }],
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("after the investor role is removed", () => {
  it("can't register a new investment", async () => {
    users.findUserById.mockResolvedValue(formerInvestor);
    await expect(
      InvestmentSvc.createInvestment("inv-1", {
        type: "capital",
        name: "Stage lights fund",
        revenueSharePercent: 10,
      } as never),
    ).rejects.toThrow(/Only Partner Foxers \(investors\)/);
    expect(repo.createInvestment).not.toHaveBeenCalled();
  });

  it("can't propose a partnership (the permission comes only from the role)", () => {
    expect(can(formerInvestor, "partnership:propose")).toBe(false);
    expect(
      can(
        { systemRole: "user", roleType: ["providerFoxer", "investor"] },
        "partnership:propose",
      ),
    ).toBe(true);
  });

  it("still receives the revenue share of an investment the owner accepted", async () => {
    // The split reads the accepted, active investments and never the
    // partner's roles, so removing the role leaves the agreement paying.
    const findMany = vi.fn(async () => [
      { partnerId: "inv-1", revenueSharePercent: 10 },
    ]);
    const result = await PayoutSvc.resolveInvestorSplit(
      { partnerInvestment: { findMany } } as never,
      1000,
      { targetVenueId: "v1" },
    );

    expect(result.investorCuts).toEqual([{ partnerId: "inv-1", amount: 100 }]);
    expect(result.ownerAmount).toBe(900);
    const [[args]] = findMany.mock.calls as unknown as [
      [{ where: Record<string, unknown> }],
    ];
    expect(args.where).toMatchObject({
      status: "active",
      ownerAcceptedAt: { not: null },
    });
    expect(JSON.stringify(args.where)).not.toContain("roleType");
  });
});

describe("Investor permissions never come from Provider status or a specialty", () => {
  it.each([
    [{ systemRole: "user", roleType: ["providerFoxer"] }],
    [{ systemRole: "user", roleType: ["providerFoxer", "organizer"] }],
    [{ systemRole: "admin_secretary", roleType: ["providerFoxer"] }],
  ])("refuses partnership:propose to %j", (subject) => {
    expect(can(subject, "partnership:propose")).toBe(false);
  });
});
