import {
  PayoutFailureReason,
  PayoutSourceType,
  PayoutStatus,
  Prisma,
  type Payout,
} from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import {
  decimalsOf,
  fromStripeAmount,
  toStripeAmount,
} from "../../utils/currency";
import { fromTransferUnits, toTransferUnits } from "./settled-amount";

export interface DeductionOrder {
  /** What it is for: a second one with the same key is not recorded. */
  key: string;
  providerId: string;
  sourceType: PayoutSourceType;
  sourceId: string;
  amount: Prisma.Decimal;
  refundId?: string;
}

/** A part of a sent transfer that must be reversed at Stripe. */
export interface Reversal {
  deductionId: string;
  amount: Prisma.Decimal;
  transferId: string;
  currency: string;
  /** `amount` of the transfer, as Stripe counts it. */
  units: number;
  /** Asked before without an answer: it may have been made. */
  triedBefore: boolean;
  /** How often Stripe refused it for a reason that passes. */
  refusals: number;
}

export type Applied =
  | { kind: "none" }
  /**
   * Nothing is left to pay, but an earlier attempt may have sent it. What voided
   * it stays open until that is known: `searched` closes it.
   */
  | { kind: "maybeSent"; deductionIds: string[] }
  | { kind: "reverse"; reversals: Reversal[] };

const ZERO = new Prisma.Decimal(0);

/** Payouts an investor's revenue share is cut from, on the same `sourceId`. */
export const SHARED_WITH_INVESTORS: PayoutSourceType[] = [
  PayoutSourceType.event_venue_transaction,
  PayoutSourceType.event_host_markup,
];

/** Names what one payout was sent too much of, which is its recipient's only. */
const SENT_BEFORE = "sent-before-refund:";

/** An owner's deduction that the investors haven't been given their part of. */
const unshared = {
  sourceType: { in: SHARED_WITH_INVESTORS },
  sharedAt: null,
  settledAt: null,
  // Already asked of Stripe in full, before shares counted refunds.
  reversalTriedAt: null,
  NOT: { key: { startsWith: SENT_BEFORE } },
} satisfies Prisma.PayoutDeductionWhereInput;

/** The ledger of what refunds take off payouts (api#928, api#929). */
export default class PayoutDeductionRepo {
  /** Dashboard reversals already consumed by a payout deduction. */
  static async recordedOutsideReversalIds(
    payoutId: string,
    reversalIds: string[],
  ): Promise<Set<string>> {
    if (reversalIds.length === 0) return new Set();
    const payout = await prisma.payout.findUniqueOrThrow({
      where: { id: payoutId },
      select: { providerId: true, sourceType: true, sourceId: true },
    });
    const rows = await prisma.payoutDeduction.findMany({
      where: {
        ...payout,
        key: { in: reversalIds.map((id) => `stripe-reversal:${id}`) },
      },
      select: { key: true },
    });
    return new Set(rows.map(({ key }) => key.slice("stripe-reversal:".length)));
  }

  static async hasOpenDeduction(deductionId: string): Promise<boolean> {
    return Boolean(
      await prisma.payoutDeduction.findFirst({
        where: { id: deductionId, settledAt: null },
        select: { id: true },
      }),
    );
  }

  static async record(
    orders: DeductionOrder[],
    db: AppTransactionClient = prisma,
  ): Promise<void> {
    // Serialize refund creation with dashboard transfer-reversal webhooks.
    if (db === prisma) {
      await prisma.$transaction((tx) => this.record(orders, tx));
      return;
    }
    const data = orders
      .map((o) => ({ ...o, amount: o.amount.toDecimalPlaces(2) }))
      .filter((o) => o.amount.gt(0));
    if (data.length === 0) return;
    const payouts = await db.payout.findMany({
      where: {
        OR: data.map((order) => ({
          providerId: order.providerId,
          sourceType: order.sourceType,
          sourceId: order.sourceId,
        })),
      },
      select: { id: true, providerId: true, sourceType: true, sourceId: true },
    });
    if (payouts.length) {
      await db.$executeRaw`SELECT id FROM payouts WHERE id IN (${Prisma.join(payouts.map((p) => p.id))}) ORDER BY id FOR UPDATE`;
    }
    const insert: (DeductionOrder & {
      amount: Prisma.Decimal;
      refusedNote?: string;
    })[] = [];
    for (const order of data) {
      if (order.refundId) {
        const outside = await db.payoutDeduction.findMany({
          where: {
            providerId: order.providerId,
            sourceType: order.sourceType,
            sourceId: order.sourceId,
            amount: order.amount,
            refundId: null,
            settledAt: { not: null },
            key: { startsWith: "stripe-reversal:" },
          },
          select: { id: true, refusedNote: true },
        });
        if (outside.length === 1 && !outside[0].refusedNote) {
          const linked = await db.payoutDeduction.updateMany({
            where: { id: outside[0].id, refundId: null },
            data: { refundId: order.refundId },
          });
          if (linked.count === 1) continue;
        }
        if (outside.length > 1 || outside.some((row) => row.refusedNote)) {
          const payout = payouts.find(
            (p) =>
              p.providerId === order.providerId &&
              p.sourceType === order.sourceType &&
              p.sourceId === order.sourceId,
          );
          if (payout) {
            await db.payout.update({
              where: { id: payout.id },
              data: {
                reversalError:
                  "More than one dashboard transfer reversal could match this refund; admin review required.",
              },
            });
          }
          insert.push({
            ...order,
            refusedNote:
              "A dashboard transfer reversal may match this refund; admin review required.",
          });
          continue;
        }
      }
      insert.push(order);
    }
    if (insert.length) {
      await db.payoutDeduction.createMany({
        data: insert,
        skipDuplicates: true,
      });
    }
  }

  /**
   * What refunds took off, or will take off, everyone paid from each source,
   * without the refund [except]. Investors' parts are on the same source.
   */
  static async takenBySource(
    sourceIds: string[],
    except: string,
    db: AppTransactionClient = prisma,
  ): Promise<Map<string, Prisma.Decimal>> {
    const rows = await db.payoutDeduction.groupBy({
      by: ["sourceId"],
      where: {
        sourceId: { in: sourceIds },
        AND: [{ refundId: { not: null } }, { refundId: { not: except } }],
        NOT: { key: { startsWith: SENT_BEFORE } },
      },
      _sum: { amount: true },
    });
    return new Map(rows.map((r) => [r.sourceId, r._sum.amount ?? ZERO]));
  }

  /**
   * An investor's share is of what is left after refunds (api#937), so what
   * comes off the owner's payout is split between them in the proportions the
   * payouts were made in. Those never change, whatever happened since to the
   * agreement or to the payouts. Once per deduction: the caller holds the row
   * locks of every payout on this source, which are all made together.
   */
  private static async shareWithInvestors(
    sourceId: string,
    tx: AppTransactionClient,
  ): Promise<void> {
    const open = await tx.payoutDeduction.findMany({
      where: { ...unshared, sourceId },
    });
    if (open.length === 0) return;
    const investors = await tx.payout.findMany({
      where: { sourceId, sourceType: PayoutSourceType.investor_revenue_share },
      orderBy: { id: "asc" },
    });
    const now = new Date();
    for (const d of open) {
      // None when the investors get all of it.
      const owner = await tx.payout.findFirst({
        where: {
          sourceId,
          sourceType: d.sourceType,
          providerId: d.providerId,
        },
      });
      const all = investors.reduce(
        (sum, p) => sum.add(p.allocationAmount),
        owner?.allocationAmount ?? ZERO,
      );
      let left = d.amount;
      if (all.gt(0)) {
        const parts = investors.map((p, i) => {
          const last = !owner && i === investors.length - 1;
          const amount = last
            ? left
            : Prisma.Decimal.min(
                left,
                d.amount
                  .mul(p.allocationAmount)
                  .div(all)
                  .toDecimalPlaces(decimalsOf(p.currency)),
              );
          left = left.sub(amount);
          return {
            key: `${d.key}:investor:${p.providerId}`,
            providerId: p.providerId,
            sourceType: p.sourceType,
            sourceId,
            amount,
            refundId: d.refundId ?? undefined,
          };
        });
        await this.record(parts, tx);
      }
      await tx.payoutDeduction.update({
        where: { id: d.id },
        data: {
          amount: left,
          sharedAt: now,
          ...(left.lte(0) && { settledAt: now }),
        },
      });
    }
  }

  /**
   * Takes what is still open off a payout, under its row lock. An unsent one is
   * lowered, and is `source_refunded` only once nothing is left. For a sent one
   * it says what to reverse, never past what the recipient still has.
   */
  static async apply(payoutId: string): Promise<Applied> {
    return prisma.$transaction(async (tx): Promise<Applied> => {
      // With the others on its source, always in the same order: a refund is
      // shared between them.
      await tx.$executeRaw`
        SELECT id FROM payouts
        WHERE "sourceId" = (SELECT "sourceId" FROM payouts WHERE id = ${payoutId})
        ORDER BY id FOR UPDATE`;
      const payout = await tx.payout.findUnique({ where: { id: payoutId } });
      if (!payout) return { kind: "none" };
      await this.shareWithInvestors(payout.sourceId, tx);
      const open = await tx.payoutDeduction.findMany({
        where: {
          sourceType: payout.sourceType,
          sourceId: payout.sourceId,
          providerId: payout.providerId,
          settledAt: null,
          refusedNote: null,
          // Recorded since the lines above: whoever recorded it applies it.
          NOT: unshared,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      if (open.length === 0) return { kind: "none" };
      const now = new Date();
      const settle = (ids: string[]) =>
        tx.payoutDeduction.updateMany({
          where: { id: { in: ids } },
          data: { settledAt: now },
        });

      if (payout.status === PayoutStatus.paid) {
        // Paid with no transfer id shouldn't happen: nothing to reverse.
        const transferId = payout.providerReference;
        let left = transferId
          ? payout.payoutAmount.sub(payout.reversedAmount)
          : ZERO;
        // Decided by an earlier try whose answer was lost: already spoken for.
        for (const d of open) left = left.sub(d.reverseAmount ?? 0);
        const reversals: Reversal[] = [];
        for (const d of open) {
          let amount = d.reverseAmount;
          if (!amount) {
            // Stripe takes whole units of the currency only.
            const asked = new Prisma.Decimal(
              fromStripeAmount(
                toStripeAmount(d.amount.toNumber(), payout.currency),
                payout.currency,
              ),
            );
            amount = Prisma.Decimal.max(0, Prisma.Decimal.min(asked, left));
            left = left.sub(amount);
          }
          if (amount.lte(0) || !transferId) {
            await settle([d.id]);
            continue;
          }
          await tx.payoutDeduction.update({
            where: { id: d.id },
            data: { reverseAmount: amount, reversalTriedAt: now },
          });
          reversals.push({
            deductionId: d.id,
            amount,
            transferId,
            currency: payout.currency,
            units: toTransferUnits(amount, payout),
            triedBefore: d.reversalTriedAt !== null,
            refusals: d.refusals,
          });
        }
        return reversals.length > 0
          ? { kind: "reverse", reversals }
          : { kind: "none" };
      }

      const ids = open.map((d) => d.id);
      const maybeSent = payout.transferAttempts > 0;
      // Voided before: it is never paid, so there is nothing more to take.
      if (payout.failureReason === PayoutFailureReason.source_refunded) {
        if (maybeSent && !payout.providerReference) {
          return { kind: "maybeSent", deductionIds: ids };
        }
        await settle(ids);
        return { kind: "none" };
      }
      const left = open.reduce(
        (sum, d) => sum.sub(d.amount),
        payout.payoutAmount,
      );
      if (left.gt(0)) {
        await tx.payout.update({
          where: { id: payoutId },
          data: { payoutAmount: left },
        });
        await settle(ids);
        return { kind: "none" };
      }
      await tx.payout.update({
        where: { id: payoutId },
        data: {
          status: PayoutStatus.failed,
          failureReason: PayoutFailureReason.source_refunded,
          failureMessage: "The booking line was cancelled or refunded",
        },
      });
      if (maybeSent) return { kind: "maybeSent", deductionIds: ids };
      await settle(ids);
      return { kind: "none" };
    });
  }

  /** Stripe was searched for a transfer of a voided payout. */
  static async searched(ids: string[]): Promise<void> {
    await prisma.payoutDeduction.updateMany({
      where: { id: { in: ids }, settledAt: null },
      data: { settledAt: new Date() },
    });
  }

  /** Records a reversal Stripe made, once, however often it is reported. */
  static async reversed(payoutId: string, r: Reversal): Promise<void> {
    await prisma.$transaction(async (tx) => {
      // The payout first, as `apply` does.
      await tx.$executeRaw`SELECT id FROM payouts WHERE id = ${payoutId} FOR UPDATE`;
      const { count } = await tx.payoutDeduction.updateMany({
        where: { id: r.deductionId, settledAt: null },
        data: { settledAt: new Date() },
      });
      if (count === 0) return;
      const payout = await tx.payout.update({
        where: { id: payoutId },
        data: { reversedAmount: { increment: r.amount } },
      });
      // An earlier one Stripe refused still needs an admin: its note stays.
      const refused = await tx.payoutDeduction.findFirst({
        where: {
          sourceType: payout.sourceType,
          sourceId: payout.sourceId,
          providerId: payout.providerId,
          refusedNote: { not: null },
        },
        orderBy: { createdAt: "asc" },
        select: { refusedNote: true },
      });
      await tx.payout.update({
        where: { id: payoutId },
        data: { reversalError: refused?.refusedNote ?? null },
      });
    });
  }

  /**
   * What a dashboard reversal of [units] took off the payout. When it matches
   * an open deduction, exactly that: a conversion back can be a centavo off.
   */
  static async amountOfUnits(payout: Payout, units: number) {
    const open = payout.settledAmount
      ? await prisma.payoutDeduction.findMany({
          where: {
            providerId: payout.providerId,
            sourceType: payout.sourceType,
            sourceId: payout.sourceId,
            settledAt: null,
            refundId: { not: null },
          },
          select: { amount: true },
        })
      : [];
    return (
      open.find((d) => toTransferUnits(d.amount, payout) === units)?.amount ??
      fromTransferUnits(units, payout)
    );
  }

  /** A reversal somebody made in Stripe's dashboard, counted once (api#938). */
  static async reversedOutside(
    payoutId: string,
    reversalId: string,
    amount: Prisma.Decimal,
  ): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM payouts WHERE id = ${payoutId} FOR UPDATE`;
      const payout = await tx.payout.findUniqueOrThrow({
        where: { id: payoutId },
      });
      const matches = await tx.payoutDeduction.findMany({
        where: {
          providerId: payout.providerId,
          sourceType: payout.sourceType,
          sourceId: payout.sourceId,
          amount,
          settledAt: null,
          refundId: { not: null },
          NOT: { key: { startsWith: "stripe-reversal:" } },
        },
        select: { id: true, refundId: true },
      });
      const match = matches.length === 1 ? matches[0] : null;
      const { count } = await tx.payoutDeduction.createMany({
        data: [
          {
            key: `stripe-reversal:${reversalId}`,
            providerId: payout.providerId,
            sourceType: payout.sourceType,
            sourceId: payout.sourceId,
            // This row is idempotency evidence for the outside reversal. If
            // its matching refund deduction already exists, keep the money in
            // that row so it is counted only once by refund reconciliation.
            amount: match ? ZERO : amount,
            reverseAmount: amount,
            settledAt: new Date(),
            ...(match?.refundId && { refundId: match.refundId }),
            ...(matches.length > 1 && {
              refusedNote:
                "A dashboard transfer reversal matched multiple refund deductions; admin review required.",
            }),
          },
        ],
        skipDuplicates: true,
      });
      if (count === 0) return false;
      if (match) {
        await tx.payoutDeduction.updateMany({
          where: { id: match.id, settledAt: null },
          data: { settledAt: new Date() },
        });
      } else if (matches.length > 1) {
        await tx.payoutDeduction.updateMany({
          where: { id: { in: matches.map((row) => row.id) }, settledAt: null },
          data: {
            refusedNote:
              "A dashboard transfer reversal could match this deduction, but multiple refunds have the same amount; admin review required.",
          },
        });
      }
      await tx.payout.update({
        where: { id: payoutId },
        data: {
          reversedAmount: Prisma.Decimal.min(
            payout.payoutAmount,
            payout.reversedAmount.add(amount),
          ),
          ...(matches.length > 1 && {
            reversalError:
              "More than one payout deduction matched a dashboard transfer reversal; admin review required.",
          }),
        },
      });
      return true;
    });
  }

  /** Stops a refund deduction for an admin to reconcile when matching is ambiguous. */
  static async ambiguousOutside(
    payoutId: string,
    r: Reversal,
    note: string,
  ): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM payouts WHERE id = ${payoutId} FOR UPDATE`;
      await tx.payoutDeduction.updateMany({
        where: { id: r.deductionId, settledAt: null },
        data: { refusedNote: note },
      });
      await tx.payout.update({
        where: { id: payoutId },
        data: { reversalError: note },
      });
    });
  }

  /** Stripe refused it for good: an admin settles it in Stripe. */
  static async refused(payoutId: string, r: Reversal, note: string) {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM payouts WHERE id = ${payoutId} FOR UPDATE`;
      const { count } = await tx.payoutDeduction.updateMany({
        where: { id: r.deductionId, settledAt: null },
        data: { settledAt: new Date(), refusedNote: note },
      });
      if (count === 0) return;
      await tx.payout.update({
        where: { id: payoutId },
        data: { reversalError: note },
      });
    });
  }

  /** It is tried again by the sweep, under a new key if Stripe refused it. */
  static async later(
    payoutId: string,
    r: Reversal,
    note: string,
    refused: boolean,
  ) {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM payouts WHERE id = ${payoutId} FOR UPDATE`;
      const { count } = await tx.payoutDeduction.updateMany({
        where: { id: r.deductionId, settledAt: null, refusals: r.refusals },
        data: refused
          ? { refusals: { increment: 1 } }
          : { reversalTriedAt: new Date() },
      });
      if (count === 0) return;
      await tx.payout.update({
        where: { id: payoutId },
        data: { reversalError: note },
      });
    });
  }

  /**
   * Refunds of lines whose commission a payout doesn't hold take nothing off
   * it. [counts] says whether it holds a line's.
   */
  static async dropUncounted(
    bookingId: string,
    counts: (open: string[]) => Promise<Set<string>>,
  ): Promise<void> {
    const open = await prisma.payoutDeduction.findMany({
      where: {
        sourceType: PayoutSourceType.event_host_markup,
        sourceId: bookingId,
        settledAt: null,
        sharedAt: null,
        reversalTriedAt: null,
        refundId: { not: null },
      },
      select: {
        id: true,
        refund: {
          select: {
            assetTransactionId: true,
            serviceTransactionId: true,
            venueTransactionId: true,
          },
        },
      },
    });
    const lineOf = (d: (typeof open)[number]) =>
      d.refund?.assetTransactionId ??
      d.refund?.serviceTransactionId ??
      d.refund?.venueTransactionId;
    const lines = open.flatMap((d) => lineOf(d) ?? []);
    if (lines.length === 0) return;
    const counted = await counts(lines);
    const none = open.filter((d) => {
      const line = lineOf(d);
      return line && !counted.has(line);
    });
    await this.searched(none.map((d) => d.id));
  }

  /**
   * A transfer that went out with more than the payout was lowered to while it
   * was being sent: the payout is paid as sent, and the rest is taken back.
   * False when the payout is no longer waiting for this transfer.
   */
  static async paidMore(
    payoutId: string,
    transferId: string,
    sent: Prisma.Decimal,
  ): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM payouts WHERE id = ${payoutId} FOR UPDATE`;
      const payout = await tx.payout.findUnique({ where: { id: payoutId } });
      if (!payout || payout.status !== PayoutStatus.pending) return false;
      await tx.payout.update({
        where: { id: payoutId },
        data: {
          status: PayoutStatus.paid,
          payoutAmount: sent,
          providerReference: transferId,
          paidAt: new Date(),
          failureReason: null,
          failureMessage: null,
        },
      });
      await this.record(
        [
          {
            key: `${SENT_BEFORE}${transferId}`,
            providerId: payout.providerId,
            sourceType: payout.sourceType,
            sourceId: payout.sourceId,
            amount: sent.sub(payout.payoutAmount),
          },
        ],
        tx,
      );
      return true;
    });
  }

  /** Payouts with something still to be taken off, the longest untried first. */
  static async payoutsWithOpen(take: number): Promise<string[]> {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT p.id
      FROM payout_deductions d
      JOIN payouts p
        ON p."sourceId" = d."sourceId"
       AND ((p."sourceType" = d."sourceType" AND p."providerId" = d."providerId")
         OR (p."sourceType" = 'investor_revenue_share' AND d."sharedAt" IS NULL
             AND d."sourceType" IN ('event_venue_transaction', 'event_host_markup')))
      WHERE d."settledAt" IS NULL AND d."refusedNote" IS NULL
      GROUP BY p.id
      ORDER BY MIN(d."reversalTriedAt") ASC NULLS FIRST, MIN(d."createdAt")
      LIMIT ${take}`;
    return rows.map((r) => r.id);
  }
}
