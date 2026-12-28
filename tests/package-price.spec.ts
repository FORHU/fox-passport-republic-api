import { describe, expect, it } from "vitest";
import { buildEventBreakdown } from "../src/modules/pricing/event-breakdown";
import {
  PackagePriceTooLowError,
  settlePackagePrice,
} from "../src/modules/pricing/package-price";

/** api#858: one selling price, shared over the Suppliers' own prices. */
const costs = (...prices: number[]) =>
  buildEventBreakdown(
    prices.map((unitPrice, i) => ({
      kind: "service" as const,
      itemId: `l${i}`,
      category: "catering",
      unitPrice,
    })),
    {
      commissionPct: 0,
      platformFees: prices.map(() => ({ percentage: 5 })),
      processingFeePct: 3,
    },
  );
const cents = (n: number) => Math.round(n * 100);
const sum = (ns: number[]) => ns.reduce((a, n) => a + cents(n), 0);

describe("settlePackagePrice", () => {
  it("adds up to exactly the selling price, leaving Suppliers and fees alone", () => {
    for (const [price, prices] of [
      [10000, [3000, 1500, 700]],
      [1000.01, [333.33, 333.33, 0.01]],
      [99999.99, [1, 2, 3, 4, 5, 6, 7]],
    ] as [number, number[]][]) {
      const before = costs(...prices);
      const b = settlePackagePrice(price, before);
      expect(b.total).toBe(price);
      expect(sum(b.lines.map((l) => l.lineTotal))).toBe(cents(price));
      expect(sum(b.lines.map((l) => l.commission))).toBe(
        cents(b.commissionTotal),
      );
      expect(b.lines.map((l) => l.price)).toEqual(prices);
      expect(b.lines.map((l) => l.platformFee)).toEqual(
        before.lines.map((l) => l.platformFee),
      );
      expect(b.lines.every((l) => l.commission >= 0)).toBe(true);
      // Fits commissionPct's column, however large the margin.
      expect(b.lines.every((l) => l.commissionPct <= 999.99)).toBe(true);
    }
  });

  it("allows a price that exactly covers the cost, and refuses a centavo less", () => {
    const c = costs(1000); // 1000 + 50 + 30
    expect(settlePackagePrice(1080, c).commissionTotal).toBe(0);
    expect(() => settlePackagePrice(1079.99, c)).toThrow(
      PackagePriceTooLowError,
    );
  });

  it("shares evenly when every Supplier is free, and refuses a package with none", () => {
    const b = settlePackagePrice(100, costs(0, 0, 0));
    expect(sum(b.lines.map((l) => l.commission))).toBe(10000);
    expect(() => settlePackagePrice(100, costs())).toThrow(
      PackagePriceTooLowError,
    );
  });

  it("doesn't tell whoever asked what the Suppliers cost", () => {
    try {
      settlePackagePrice(10, costs(1000));
      expect.unreachable();
    } catch (e) {
      const err = e as PackagePriceTooLowError;
      expect(err).toMatchObject({
        status: 409,
        code: "PACKAGE_REPRICE_REQUIRED",
      });
      expect(err.message).not.toMatch(/1080|1,080/);
      expect(err.details).toBeUndefined();
    }
  });
});
