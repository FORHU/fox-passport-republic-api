import type { Prisma, PurchaseKind, PurchaseStatus } from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

type Db = AppTransactionClient;

/** Packages, Token top-ups and what citizens bought (api#659). */
export default class VoiceShopRepo {
  static packages(activeOnly = true) {
    return prisma.voicePackage.findMany({
      where: activeOnly ? { active: true } : {},
      orderBy: { messages: "asc" },
      select: {
        id: true,
        messages: true,
        pricePhp: true,
        priceTokens: true,
        active: true,
      },
    });
  }

  static tokenPacks(activeOnly = true) {
    return prisma.tokenPack.findMany({
      where: activeOnly ? { active: true } : {},
      orderBy: { tokens: "asc" },
      select: { id: true, tokens: true, pricePhp: true, active: true },
    });
  }

  static findPackage(id: string) {
    return prisma.voicePackage.findUnique({ where: { id } });
  }

  static findTokenPack(id: string) {
    return prisma.tokenPack.findUnique({ where: { id } });
  }

  static updatePackage(id: string, data: Prisma.VoicePackageUpdateInput) {
    return prisma.voicePackage.update({ where: { id }, data });
  }

  static updateTokenPack(id: string, data: Prisma.TokenPackUpdateInput) {
    return prisma.tokenPack.update({ where: { id }, data });
  }

  static findByKey(key: string) {
    return prisma.walletPurchase.findUnique({ where: { key } });
  }

  static findByIntent(paymentIntentId: string) {
    return prisma.walletPurchase.findFirst({ where: { paymentIntentId } });
  }

  /** Locked until the transaction ends, so its reversals go one at a time. */
  static async lockPurchase(db: Db, id: string) {
    await db.$executeRaw`SELECT id FROM wallet_purchases WHERE id = ${id} FOR UPDATE`;
    return db.walletPurchase.findUniqueOrThrow({ where: { id } });
  }

  static setReversal(
    db: Db,
    id: string,
    data: { reversedUnits: number; takenBackUnits: number; reversedAt: Date },
  ) {
    return db.walletPurchase.update({ where: { id }, data });
  }

  /**
   * Before a balance is given anything back: a reversal locks its purchase and
   * then the balance, so a return takes them in the same order.
   */
  static lockOwing(db: Db, userId: string) {
    return db.$executeRaw`SELECT id FROM wallet_purchases WHERE "userId" = ${userId} AND "reversedUnits" > "takenBackUnits" ORDER BY id FOR UPDATE`;
  }

  /** Purchases undone after some of what they gave was spent, oldest first. */
  static async stillOwing(db: Db, userId: string, kind: PurchaseKind) {
    const rows = await db.walletPurchase.findMany({
      where: { userId, kind, status: "completed", reversedUnits: { gt: 0 } },
      orderBy: { createdAt: "asc" },
      select: { id: true, reversedUnits: true, takenBackUnits: true },
    });
    return rows.filter((r) => r.reversedUnits > r.takenBackUnits);
  }

  /** Takes bought Tokens, or as many as are left. Earned ones are never used. */
  static async takeBoughtTokens(db: Db, userId: string, tokens: number) {
    const locked = await db.passport.updateMany({
      where: { userId },
      data: { updatedAt: new Date() },
    });
    if (locked.count === 0) return 0;
    const passport = await db.passport.findUnique({
      where: { userId },
      select: { purchasedCoins: true },
    });
    const taken = Math.min(passport!.purchasedCoins, tokens);
    if (taken > 0) {
      await db.passport.update({
        where: { userId },
        data: { purchasedCoins: { decrement: taken } },
      });
    }
    return taken;
  }

  static findPurchase(id: string) {
    return prisma.walletPurchase.findUnique({ where: { id } });
  }

  static create(
    data: Prisma.WalletPurchaseUncheckedCreateInput,
    db: Db = prisma,
  ) {
    return db.walletPurchase.create({ data });
  }

  static setSession(id: string, stripeSessionId: string, checkoutUrl: string) {
    return prisma.walletPurchase.update({
      where: { id },
      data: { stripeSessionId, checkoutUrl },
    });
  }

  static setIntent(id: string, paymentIntentId: string) {
    return prisma.walletPurchase.update({
      where: { id },
      data: { paymentIntentId },
    });
  }

  static removePending(id: string) {
    return prisma.walletPurchase.deleteMany({
      where: { id, status: "pending" },
    });
  }

  /** Moves a purchase on once; false when it had already moved. */
  static async move(
    db: Db,
    id: string,
    from: PurchaseStatus[],
    data: Prisma.WalletPurchaseUpdateManyMutationInput,
  ) {
    const done = await db.walletPurchase.updateMany({
      where: { id, status: { in: from } },
      data,
    });
    return done.count === 1;
  }

  static history(userId: string, take = 50) {
    return prisma.walletPurchase.findMany({
      where: { userId, status: "completed" },
      orderBy: { createdAt: "desc" },
      take,
      select: {
        id: true,
        kind: true,
        method: true,
        messages: true,
        tokens: true,
        pricePhp: true,
        boughtTokensSpent: true,
        earnedTokensSpent: true,
        completedAt: true,
      },
    });
  }

  static async tokens(userId: string) {
    const passport = await prisma.passport.findUnique({
      where: { userId },
      select: { coins: true, purchasedCoins: true },
    });
    return {
      earned: passport?.coins ?? 0,
      bought: passport?.purchasedCoins ?? 0,
    };
  }

  /**
   * Takes the price from bought Tokens first, since earned ones have other
   * uses. Null when there are not enough of both.
   */
  static async spendTokens(db: Db, userId: string, price: number) {
    // Writing first locks the row, so the split below can't go stale.
    const locked = await db.passport.updateMany({
      where: { userId },
      data: { updatedAt: new Date() },
    });
    if (locked.count === 0) return null;
    const passport = await db.passport.findUnique({
      where: { userId },
      select: { coins: true, purchasedCoins: true },
    });
    const bought = Math.min(passport!.purchasedCoins, price);
    const earned = price - bought;
    if (passport!.coins < earned) return null;
    await db.passport.update({
      where: { userId },
      data: {
        coins: { decrement: earned },
        purchasedCoins: { decrement: bought },
      },
    });
    return { bought, earned };
  }

  /** The reward ledger's record of earned Tokens spent. */
  static async recordEarnedSpend(
    db: Db,
    userId: string,
    tokens: number,
    reason: string,
  ) {
    // It needs a grant to hang on, as perks and vouchers do.
    const grant = await db.rewardEvent.findFirst({
      where: { userId },
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    if (!grant) return;
    await db.rewardLifecycle.create({
      data: {
        grantEventId: grant.id,
        userId,
        type: "REDEMPTION",
        coinsDelta: -tokens,
        reason,
      },
    });
  }

  /** Puts a hold back where it was taken from. */
  static refundTokens(
    db: Db,
    userId: string,
    { bought, earned }: { bought: number; earned: number },
  ) {
    return db.passport.update({
      where: { userId },
      data: {
        coins: { increment: earned },
        purchasedCoins: { increment: bought },
      },
    });
  }

  static addBoughtTokens(db: Db, userId: string, tokens: number) {
    return db.passport.upsert({
      where: { userId },
      create: { userId, purchasedCoins: tokens },
      update: { purchasedCoins: { increment: tokens } },
    });
  }
}
