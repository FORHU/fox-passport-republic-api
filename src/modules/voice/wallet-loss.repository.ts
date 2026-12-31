import { Prisma } from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

/** FoxPassport's losses on purchases whose payment was undone (D19). */
export default class WalletLossRepo {
  /** What is written down for a purchase so far. */
  static async of(db: AppTransactionClient, purchaseId: string) {
    const { _sum } = await db.walletLoss.aggregate({
      where: { purchaseId },
      _sum: { units: true, amount: true },
    });
    return {
      units: _sum.units ?? 0,
      amount: _sum.amount ?? new Prisma.Decimal(0),
    };
  }

  static add(
    db: AppTransactionClient,
    data: Prisma.WalletLossUncheckedCreateInput,
  ) {
    return db.walletLoss.create({ data });
  }

  /** Every change, newest first, and what they add up to. */
  static async list(page: number, limit: number) {
    const [rows, { _sum, _count }] = await Promise.all([
      prisma.walletLoss.findMany({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.walletLoss.aggregate({ _sum: { amount: true }, _count: true }),
    ]);
    const [users, purchases] = await Promise.all([
      prisma.user.findMany({
        where: { id: { in: rows.map((r) => r.userId) } },
        select: { id: true, name: true },
      }),
      prisma.walletPurchase.findMany({
        where: { id: { in: rows.map((r) => r.purchaseId) } },
        select: { id: true, kind: true },
      }),
    ]);
    return {
      entries: rows.map((r) => ({
        ...r,
        userName: users.find((u) => u.id === r.userId)?.name ?? null,
        kind: purchases.find((p) => p.id === r.purchaseId)?.kind ?? null,
      })),
      count: _count,
      total: _sum.amount ?? new Prisma.Decimal(0),
    };
  }
}
