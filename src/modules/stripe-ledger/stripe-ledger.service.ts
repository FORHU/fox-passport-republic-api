import Stripe from "stripe";
import { Prisma } from "@prisma/client";
import { STRIPE_SECRET_KEY } from "../../config";
import { fromStripeAmount } from "../../utils/currency";
import StripeLedgerRepo from "./stripe-ledger.repository";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

/** Asked for again each time, as Stripe may list a movement a little late. */
const OVERLAP_MS = 2 * 86_400_000;

type Cost =
  | "processingCost"
  | "conversionCost"
  | "payoutCost"
  | "disputeCost"
  | "otherCost";

/** Stripe names its fees in words only: "Stripe currency conversion fee". */
function costOf(type: string, description: string | null): Cost {
  const text = description ?? "";
  if (/conversion/i.test(text)) return "conversionCost";
  if (/dispute/i.test(text)) return "disputeCost";
  if (/payout|connect/i.test(text) || type.startsWith("payout")) {
    return "payoutCost";
  }
  if (/processing/i.test(text) || type === "charge" || type === "payment") {
    return "processingCost";
  }
  return "otherCost";
}

const idOf = (v: unknown) =>
  typeof v === "string" ? v : ((v as { id?: string } | null)?.id ?? null);

/**
 * Our own copy of what moved through the Stripe balance, and what it cost
 * (owner's decision D20). It never moves money.
 */
export default class StripeLedgerSvc {
  static toEntry(
    b: Stripe.BalanceTransaction,
  ): Prisma.StripeEntryUncheckedCreateInput {
    const plain = (minor: number, currency = b.currency) =>
      new Prisma.Decimal(fromStripeAmount(minor, currency));
    const costs: Partial<Record<Cost, Prisma.Decimal>> = {};
    const add = (cost: Cost, minor: number) => {
      costs[cost] = plain(minor).add(costs[cost] ?? 0);
    };
    for (const f of b.fee_details) add(costOf(b.type, f.description), f.amount);
    // A fee billed by itself: the movement is the cost.
    if (b.type === "stripe_fee") add(costOf(b.type, b.description), -b.amount);

    const source = (typeof b.source === "object" ? b.source : null) as {
      amount?: number;
      currency?: string;
      payment_intent?: unknown;
    } | null;
    const { amount, currency } = source ?? {};
    return {
      id: b.id,
      type: b.type,
      sourceId: idOf(b.source),
      paymentIntentId: idOf(source?.payment_intent),
      sourceAmount:
        amount !== undefined && currency ? plain(amount, currency) : null,
      sourceCurrency: currency?.toUpperCase() ?? null,
      amount: plain(b.amount),
      net: plain(b.net),
      currency: b.currency.toUpperCase(),
      exchangeRate: b.exchange_rate,
      ...costs,
      createdAt: new Date(b.created * 1000),
    };
  }

  /**
   * Copies what is new. Stripe lists the newest first, so all of it is read
   * before any is saved: a stop half way must not look like the end.
   */
  static async importNew(): Promise<number> {
    if (!STRIPE_SECRET_KEY) return 0;
    const last = await StripeLedgerRepo.newest();
    const entries: Prisma.StripeEntryUncheckedCreateInput[] = [];
    const params: Stripe.BalanceTransactionListParams = {
      limit: 100,
      expand: ["data.source"],
      ...(last && {
        created: { gte: Math.floor((last.getTime() - OVERLAP_MS) / 1000) },
      }),
    };
    for (;;) {
      const page = await stripe.balanceTransactions.list(params);
      entries.push(...page.data.map((b) => this.toEntry(b)));
      if (!page.has_more || page.data.length === 0) break;
      params.starting_after = page.data[page.data.length - 1].id;
    }
    return StripeLedgerRepo.save(entries);
  }

  static costs(from: Date, to: Date) {
    return StripeLedgerRepo.costs(from, to);
  }

  static mismatches(take: number) {
    return StripeLedgerRepo.mismatches(take);
  }
}
