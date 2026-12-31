import { Prisma } from "@prisma/client";

const ZERO = new Prisma.Decimal(0);

/** A refund's part of a paid payout that its recipient hasn't given back. */
export interface UnreturnedPart {
  /** What Stripe was asked for; `amount` when it never was. */
  reverseAmount: Prisma.Decimal | null;
  amount: Prisma.Decimal;
  refusedNote: string | null;
  createdAt: Date;
  settledAt: Date | null;
}

export interface PaidPayout {
  payoutAmount: Prisma.Decimal;
  reversedAmount: Prisma.Decimal;
}

export interface Owed {
  /** Stripe refused for good: only an admin can still get it back. */
  owed: Prisma.Decimal;
  /** Still tried by itself, or waiting for an admin to match it. */
  pending: Prisma.Decimal;
}

const sum = (amounts: Prisma.Decimal[]) =>
  amounts.reduce((a, b) => a.add(b), ZERO);

/**
 * What the recipient of [payout] still holds of refunded money (D21). Worked
 * out from the deductions, so there is no second balance that could disagree
 * with them. [byHand] are reversals an admin made in Stripe that belong to no
 * refund: the ones made after a refusal pay it off.
 */
export function owedOn(
  payout: PaidPayout,
  parts: UnreturnedPart[],
  byHand: { amount: Prisma.Decimal; createdAt: Date }[],
): Owed {
  const asked = (p: UnreturnedPart) => p.reverseAmount ?? p.amount;
  const refused = parts.filter((p) => p.refusedNote && p.settledAt);
  const since = Math.min(...refused.map((p) => p.settledAt!.getTime()));
  const paidOff = sum(
    byHand.filter((r) => r.createdAt.getTime() >= since).map((r) => r.amount),
  );
  // Never more than they have of it.
  const held = Prisma.Decimal.max(
    ZERO,
    payout.payoutAmount.sub(payout.reversedAmount),
  );
  const owed = Prisma.Decimal.min(
    held,
    Prisma.Decimal.max(ZERO, sum(refused.map(asked)).sub(paidOff)),
  );
  const open = sum(parts.filter((p) => !p.settledAt).map(asked));
  return { owed, pending: Prisma.Decimal.min(held.sub(owed), open) };
}
