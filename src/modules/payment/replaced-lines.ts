import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import type { EventChargeLine } from "./event-breakdown-snapshot";

/**
 * Event lines whose Supplier was replaced after the Event was paid (api#922).
 * The invoice names the line it charged, never the one that took its place, so
 * a replacement is traced back through the accepted swaps to the invoiced line.
 */
export interface AppliedSwap {
  /** The line that was replaced. */
  from: string;
  /** The line that took its place. */
  to: string;
  /** What the swap added to (or took off) what the client pays. */
  delta: Prisma.Decimal;
  /** The payment of the difference, when the price went up. */
  paidBy: string | null;
}

/** An Event's accepted swaps, by the line each one put in place. */
export async function appliedSwaps(
  eventId: string,
): Promise<Map<string, AppliedSwap>> {
  const rows = await prisma.eventEditProposal.findMany({
    where: {
      eventId,
      type: "swap",
      status: "accepted",
      replacesTransactionId: { not: null },
      appliedTransactionId: { not: null },
    },
    select: {
      replacesTransactionId: true,
      appliedTransactionId: true,
      priceDelta: true,
      deltaPaymentIntentId: true,
    },
  });
  return new Map(
    rows.map((r) => [
      r.appliedTransactionId!,
      {
        from: r.replacesTransactionId!,
        to: r.appliedTransactionId!,
        delta: r.priceDelta,
        paidBy: r.deltaPaymentIntentId,
      },
    ]),
  );
}

/**
 * The invoiced line behind `id`: itself, or the one it replaced (a replacement
 * can be replaced too). `delta` is what the swaps since then changed and
 * `replaced` the lines passed on the way. Null when none was invoiced.
 */
export function invoicedLine(
  id: string,
  swaps: ReadonlyMap<string, AppliedSwap>,
  isInvoiced: (id: string) => boolean,
): { id: string; delta: Prisma.Decimal; replaced: string[] } | null {
  const replaced: string[] = [];
  let delta = new Prisma.Decimal(0);
  let current = id;
  while (!isInvoiced(current)) {
    const swap = swaps.get(current);
    if (!swap || replaced.includes(swap.from)) return null;
    delta = delta.add(swap.delta);
    current = swap.from;
    replaced.push(current);
  }
  return { id: current, delta, replaced };
}

type LinePrice = {
  id: string;
  agreedPrice: Prisma.Decimal;
  commissionAmount: Prisma.Decimal | null;
};

/**
 * The invoice's charged lines plus one for each replacement: what the client
 * paid for the line it replaced, moved by the difference paid or refunded, and
 * the commission moved as the stored lines say. `lines` are the Event's, the
 * replaced ones included.
 */
export function withReplacements(
  charged: Map<string, EventChargeLine>,
  swaps: ReadonlyMap<string, AppliedSwap>,
  lines: readonly LinePrice[],
): Map<string, EventChargeLine> {
  if (charged.size === 0 || swaps.size === 0) return charged;
  const out = new Map(charged);
  const byId = new Map(lines.map((l) => [l.id, l] as const));
  for (const line of lines) {
    if (charged.has(line.id)) continue;
    const origin = invoicedLine(line.id, swaps, (id) => charged.has(id));
    if (!origin) continue;
    const paid = charged.get(origin.id)!;
    const was = byId.get(origin.id)?.commissionAmount;
    const moved =
      line.commissionAmount && was
        ? line.commissionAmount.sub(was)
        : new Prisma.Decimal(0);
    out.set(line.id, {
      ...paid,
      sourceId: line.id,
      price: line.agreedPrice.toNumber(),
      commission: Prisma.Decimal.max(0, moved.add(paid.commission)).toNumber(),
      lineTotal: origin.delta.add(paid.lineTotal).toNumber(),
    });
  }
  return out;
}
