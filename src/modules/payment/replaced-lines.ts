import {
  type Payment,
  PaymentStatus,
  Prisma,
  RefundStatus,
} from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import PayableRepo from "./payable.repository";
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
  /**
   * What the client really paid more for it, or was given back: a swap made
   * before the Event was paid moved no money by itself.
   */
  delta: Prisma.Decimal;
  /** The payment of the difference, when the price went up. */
  paidBy: string | null;
}

/**
 * An Event's accepted swaps, by the line each one put in place. `unlinked` is
 * money paid on the booking beside its invoice and no swap's own payment: the
 * rest of a balance that a swap raised before it was paid.
 */
export async function appliedSwaps(
  eventId: string,
  unlinked: Prisma.Decimal = new Prisma.Decimal(0),
  db: AppTransactionClient = prisma,
): Promise<Map<string, AppliedSwap>> {
  const rows = await db.eventEditProposal.findMany({
    where: {
      eventId,
      type: "swap",
      status: "accepted",
      replacesTransactionId: { not: null },
      appliedTransactionId: { not: null },
    },
    orderBy: [{ respondedAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      replacesTransactionId: true,
      appliedTransactionId: true,
      priceDelta: true,
      deltaPaymentIntentId: true,
    },
  });
  const lowered = rows.filter((r) => r.priceDelta.lt(0));
  const givenBack = lowered.length
    ? await db.refund.findMany({
        where: {
          // One that failed is still owed, and waits to be sent (api#927).
          OR: lowered.map((r) => ({
            sendKey: { startsWith: swapRefundKey(r.id) },
          })),
        },
        select: { amount: true, sendKey: true },
      })
    : [];
  let rest = unlinked;
  const moved = (r: (typeof rows)[number]): Prisma.Decimal => {
    if (r.priceDelta.lt(0)) {
      return givenBack
        .filter((x) => x.sendKey?.startsWith(swapRefundKey(r.id)))
        .reduce((sum, x) => sum.sub(x.amount), new Prisma.Decimal(0));
    }
    // Applied only once its difference had been paid.
    if (r.deltaPaymentIntentId) return r.priceDelta;
    const paid = Prisma.Decimal.min(r.priceDelta, rest);
    rest = rest.sub(paid);
    return paid;
  };
  return new Map(
    rows.map((r) => [
      r.appliedTransactionId!,
      {
        from: r.replacesTransactionId!,
        to: r.appliedTransactionId!,
        delta: moved(r),
        paidBy: r.deltaPaymentIntentId,
      },
    ]),
  );
}

/**
 * What was paid on an Event beside its invoice's own payment, newest first
 * (the difference of a replacement that cost more, or the rest of a balance a
 * swap raised before it was paid), and its swaps with the money each moved.
 */
export async function paidBesideInvoice(
  eventId: string,
  bookingIds: readonly string[],
  invoicePaymentId: string,
  db: AppTransactionClient = prisma,
): Promise<{ payments: Payment[]; swaps: Map<string, AppliedSwap> }> {
  const beside = (
    await PayableRepo.refundablePayments(bookingIds, db, [
      PaymentStatus.refunded,
    ])
  ).filter((p) => p.id !== invoicePaymentId && p.providerReference);
  const emptied = beside.filter((p) => p.status === PaymentStatus.refunded);
  // Any swap's own payment, also one that was never applied.
  const linked = new Set(
    (
      await db.eventEditProposal.findMany({
        where: { eventId, deltaPaymentIntentId: { not: null } },
        select: { deltaPaymentIntentId: true },
      })
    ).map((p) => p.deltaPaymentIntentId),
  );
  // One given back in full still paid for a line if a line's refund emptied
  // it. If it was returned as a whole, it paid for nothing.
  const forLines = emptied.length
    ? await db.refund.findMany({
        where: {
          paymentId: { in: emptied.map((p) => p.id) },
          status: { in: [RefundStatus.pending, RefundStatus.succeeded] },
          OR: [
            { invoiceItemId: { not: null } },
            { assetTransactionId: { not: null } },
            { serviceTransactionId: { not: null } },
            { venueTransactionId: { not: null } },
            { sendKey: { startsWith: SWAP_REFUND } },
          ],
        },
        select: { paymentId: true, amount: true },
      })
    : [];
  const unlinked = beside
    .filter((p) => !linked.has(p.providerReference))
    .flatMap((p): { amount: Prisma.Decimal }[] =>
      p.status === PaymentStatus.refunded
        ? forLines.filter((r) => r.paymentId === p.id)
        : [p],
    )
    .reduce((sum, x) => sum.add(x.amount), new Prisma.Decimal(0));
  return {
    payments: beside.filter((p) => p.status !== PaymentStatus.refunded),
    swaps: await appliedSwaps(eventId, unlinked, db),
  };
}

/**
 * Takes a refund from `payments` in order, never past what each still holds:
 * Stripe refuses the whole of a refund that is too large. `short` is what
 * found no payment to come from.
 */
export function spreadRefund<P extends { id: string; amount: Prisma.Decimal }>(
  amount: Prisma.Decimal,
  payments: readonly P[],
  refunded: ReadonlyMap<string, Prisma.Decimal>,
): { parts: { from: P; amount: Prisma.Decimal }[]; short: Prisma.Decimal } {
  const parts: { from: P; amount: Prisma.Decimal }[] = [];
  let short = amount;
  for (const from of payments) {
    const part = Prisma.Decimal.min(
      short,
      from.amount.sub(refunded.get(from.id) ?? 0),
    );
    if (part.lte(0)) continue;
    parts.push({ from, amount: part });
    short = short.sub(part);
  }
  return { parts, short };
}

const SWAP_REFUND = "event-edit-decrease-";
/** Starts the key of every refund a cheaper swap sends (`EventEditSvc`). */
export const swapRefundKey = (proposalId: string) =>
  `${SWAP_REFUND}${proposalId}-`;

/** The swap a refund's send key names, if a cheaper swap sent it. */
export const swapOfRefundKey = (key: string | null): string | null =>
  key?.startsWith(SWAP_REFUND)
    ? key.slice(SWAP_REFUND.length, SWAP_REFUND.length + 36)
    : null;

/**
 * The lines a live one took the place of. One whose replacements were all
 * cancelled since still stands for what was paid.
 */
export function replacedLines(
  swaps: ReadonlyMap<string, AppliedSwap>,
  isLive: (id: string) => boolean,
): Set<string> {
  const next = new Map([...swaps.values()].map((s) => [s.from, s.to] as const));
  const out = new Set<string>();
  for (const from of next.keys()) {
    const seen = new Set([from]);
    for (
      let to = next.get(from);
      to && !seen.has(to);
      seen.add(to), to = next.get(to)
    ) {
      if (isLive(to)) {
        out.add(from);
        break;
      }
    }
  }
  return out;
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
