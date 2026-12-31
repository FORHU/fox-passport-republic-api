import type { Prisma } from "@prisma/client";
import SupplierBalanceRepo from "./supplier-balance.repository";
import { owedOn } from "./supplier-balance";

interface Balance {
  supplier: { id: string; name: string | null };
  currency: string;
  owed: Prisma.Decimal;
  pending: Prisma.Decimal;
  payouts: {
    payoutId: string;
    sourceType: string;
    sourceId: string;
    paid: string;
    returned: string;
    owed: string;
    pending: string;
    notes: string[];
    since: Date;
  }[];
}

export default class SupplierBalanceSvc {
  /**
   * Refunded money that people who were already paid still hold, per person and
   * currency, the largest first (D21). It only shows it: nothing is taken from
   * a later payout, which needs an agreement that allows it.
   */
  static async list(page: number, limit: number) {
    const balances = new Map<string, Balance>();
    for (const {
      payout,
      parts,
      byHand,
    } of await SupplierBalanceRepo.unreturned()) {
      const { owed, pending } = owedOn(payout, parts, byHand);
      if (owed.lte(0) && pending.lte(0)) continue;
      const key = `${payout.providerId}:${payout.currency}`;
      const balance = balances.get(key) ?? {
        supplier: payout.providerUser,
        currency: payout.currency,
        owed: owed.sub(owed),
        pending: pending.sub(pending),
        payouts: [],
      };
      balance.owed = balance.owed.add(owed);
      balance.pending = balance.pending.add(pending);
      balance.payouts.push({
        payoutId: payout.id,
        sourceType: payout.sourceType,
        sourceId: payout.sourceId,
        paid: payout.payoutAmount.toFixed(2),
        returned: payout.reversedAmount.toFixed(2),
        owed: owed.toFixed(2),
        pending: pending.toFixed(2),
        notes: parts.flatMap((p) => p.refusedNote ?? []),
        since: parts[0].createdAt,
      });
      balances.set(key, balance);
    }
    const all = [...balances.values()].sort(
      (a, b) => b.owed.cmp(a.owed) || b.pending.cmp(a.pending),
    );
    return {
      total: all.length,
      balances: all.slice((page - 1) * limit, page * limit).map((b) => ({
        ...b,
        owed: b.owed.toFixed(2),
        pending: b.pending.toFixed(2),
      })),
    };
  }
}
