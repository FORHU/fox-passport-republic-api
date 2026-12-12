import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import RewardRepo from "../src/modules/reward/reward.repository";

/**
 * Redemptions sent at the same moment must not all pass one balance read
 * (api#720). Before the fix, six concurrent ₱20 redemptions on a 100-Token
 * balance all succeeded and left the passport at -500.
 */
describe("RewardRepo.executeRedemptionTransaction — concurrent redemptions", () => {
  const runId = Math.random().toString(36).substring(7);
  let userId: string;
  let rewardId: string;

  const redeem = (n: number) =>
    RewardRepo.executeRedemptionTransaction({
      userId,
      reward: {
        id: rewardId,
        title: "₱20 Booking Discount",
        coinCost: 100,
        rewardType: "booking_voucher",
        discountPhp: new Prisma.Decimal(20),
        discountPercentage: null,
      },
      expiresAt: new Date(Date.now() + 24 * 3_600_000),
      voucherCode: `RWD-RACE-${runId}-${n}`,
      minSubtotal: 800,
    });

  const coins = async () =>
    (await prisma.passport.findUnique({ where: { userId } }))?.coins ?? 0;

  beforeAll(async () => {
    const user = await prisma.user.create({
      data: {
        email: `reward_race_${runId}@test.com`,
        password: "pw",
        name: "Reward Race",
      },
    });
    userId = user.id;
    await prisma.passport.create({ data: { userId, coins: 250 } });
    const reward = await prisma.coinReward.create({
      data: {
        title: `₱20 race ${runId}`,
        coinCost: 100,
        rewardType: "booking_voucher",
        discountPhp: new Prisma.Decimal(20),
      },
    });
    rewardId = reward.id;
  });

  afterAll(async () => {
    const vouchers = await prisma.voucher.findMany({
      where: { ownerUserId: userId },
      select: { promotionId: true },
    });
    await prisma.coinRedemption.deleteMany({ where: { userId } });
    await prisma.voucher.deleteMany({ where: { ownerUserId: userId } });
    await prisma.promotion.deleteMany({
      where: { id: { in: vouchers.map((v) => v.promotionId) } },
    });
    await prisma.coinReward.deleteMany({ where: { id: rewardId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("lets through only as many redemptions as the balance covers", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => redeem(i)),
    );

    const ok = results.filter((r) => r.status === "fulfilled");
    const refused = results.filter((r) => r.status === "rejected");
    // 250 Tokens cover two 100-Token redemptions, never more.
    expect(ok).toHaveLength(2);
    expect(refused).toHaveLength(4);
    for (const r of refused) {
      expect((r as PromiseRejectedResult).reason.message).toBe(
        "Insufficient coins balance.",
      );
    }

    expect(await coins()).toBe(50);
    expect(await prisma.coinRedemption.count({ where: { userId } })).toBe(2);
    expect(await prisma.voucher.count({ where: { ownerUserId: userId } })).toBe(
      2,
    );
  });

  it("reports the balance left after the spend", async () => {
    await prisma.passport.update({
      where: { userId },
      data: { coins: 100 },
    });
    const result = await redeem(99);
    expect(result.remainingCoins).toBe(0);
    await expect(redeem(100)).rejects.toThrow("Insufficient coins balance.");
  });
});
