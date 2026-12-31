import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { prisma, type AppTransactionClient } from "../../utils/prisma";
import {
  ItemBookingStatus,
  PayoutFailureReason,
  PayoutSourceType,
  PayoutStatus,
  Prisma,
  TransactionStatus,
  type Payout,
  type PayoutSend,
} from "@prisma/client";
import { STRIPE_SECRET_KEY } from "../../config";
import { conflict, notFound } from "../../utils/errors";
import { serviceEndsAt } from "../../utils/booking-status";
import { recordAudit, type AuditActor } from "../audit/audit.service";
import PayoutHoldRepo from "./payout-hold.repository";
import PayoutEligibilityRepo, {
  type PayoutDelay,
} from "./payout-eligibility.repository";
import PayoutDeductionRepo, {
  SHARED_WITH_INVESTORS,
  type Reversal,
} from "./payout-deduction.repository";
import PayoutSendRepo from "./payout-send.repository";
import {
  fromTransferUnits,
  type SettledPayout,
  type Settlement,
} from "./settled-amount";
import RefundReviewRepo from "../refund/refund-review.repository";
import {
  isIdempotencyMismatch,
  isPassingRefusal,
  isStripeRefusal,
} from "../../utils/stripe-errors";
import {
  DEFAULT_CURRENCY,
  decimalsOf,
  toStripeAmount,
} from "../../utils/currency";
import PayableRepo from "../payment/payable.repository";
import {
  eventBreakdownLines,
  type EventChargeLine,
} from "../payment/event-breakdown-snapshot";
import { appliedSwaps, withReplacements } from "../payment/replaced-lines";

type ChargedTx = {
  id: string;
  agreedPrice: Prisma.Decimal;
  commissionAmount: Prisma.Decimal | null;
};

/** Line statuses the client isn't paying for, so they earn no commission. */
const UNPAID_LINE_STATUSES = new Set<TransactionStatus>([
  TransactionStatus.rejected,
  TransactionStatus.cancelled,
]);

/** One recipient's part of a booking, to be recorded and sent. */
interface PayoutOrder {
  providerId: string;
  sourceType: PayoutSourceType;
  sourceId: string;
  amount: number;
  /** The client's payment this is funded from; see `fireTransfer`. */
  paymentReference?: string | null;
}

/** What someone earns by an Event booking, before investors get their share. */
export interface EventDue {
  providerId: string;
  sourceType: PayoutSourceType;
  sourceId: string;
  amount: Prisma.Decimal;
  sharedBy?: { targetVenueId: string } | { targetEventId: string };
}

type BookingKind = "event" | "asset" | "service";

/** Payouts not recorded this long after completion were left behind. */
const PAYOUTS_LATE_MS = 5 * 60_000;

const payoutKey = (
  p: Pick<PayoutOrder, "providerId" | "sourceType" | "sourceId">,
) => `${p.sourceType}:${p.sourceId}:${p.providerId}`;

const asPayout = (send: PayoutSend): SettledPayout => ({
  payoutAmount: send.amount,
  currency: send.currency,
  settledAmount: send.settledAmount,
  settledCurrency: send.settledCurrency,
});

/** What Stripe is asked to transfer, as it counts it. */
const sentUnits = (send: PayoutSend) =>
  toStripeAmount(
    (send.settledAmount ?? send.amount).toNumber(),
    send.settledCurrency ?? send.currency,
  );

const messageOf = (e: unknown) => (e as Error).message ?? "unknown error";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

/**
 * Check-in at the door waits for this lookup, so it gives up long before
 * Stripe's own 80 seconds. The charge is asked for again when the payout is
 * sent.
 */
const CHARGE_LOOKUP = { timeout: 10_000, maxNetworkRetries: 1 };

/**
 * Unified payout ledger — see docs/adr/0002-stripe-connect-payouts.md.
 * Every Transfer to a Mayor/Foxer/Host goes through here, regardless of which
 * flow it came from (direct Asset/Service booking, or a multi-provider Event
 * booking). Separate Charges and Transfers: the citizen's payment already
 * landed in the platform's own Stripe balance (PaymentIntent) — this only
 * moves the recipient's share out of that balance afterward.
 *
 * `../payment/payout.service.ts` (`PaymentPayoutSvc`) is a second, equally
 * real entry point for the newer Invoice/Checkout flow — see this ADR's
 * "Addendum: why there are two payout-computing services" for why that one
 * isn't dead duplication. Both end up calling `fireTransfer` below.
 */
export default class PayoutSvc {
  /**
   * A Foxer's own payout ledger — every row they've been the recipient of,
   * newest first, plus paid/pending running totals so a dashboard doesn't
   * need to re-sum the page it's looking at (or re-fetch every row just to
   * show a balance).
   */
  static async getPayoutsForProvider(providerId: string, page = 1, limit = 20) {
    const skip = (page - 1) * limit;

    // Totals are of peso payouts only: amounts in different currencies can't
    // be added. Each row says its own currency (api#785).
    const currency = DEFAULT_CURRENCY;
    const [payouts, total, paidTotal, pendingTotal] = await Promise.all([
      prisma.payout.findMany({
        where: { providerId },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.payout.count({ where: { providerId } }),
      prisma.payout.aggregate({
        where: { providerId, currency, status: PayoutStatus.paid },
        _sum: { payoutAmount: true, reversedAmount: true },
      }),
      prisma.payout.aggregate({
        // A payout waiting for its recipient's Stripe setup is stored as
        // failed until it can be sent, but it is still owed (api#807).
        where: {
          providerId,
          currency,
          OR: [
            { status: PayoutStatus.pending },
            {
              status: PayoutStatus.failed,
              failureReason: PayoutFailureReason.not_onboarded,
            },
          ],
        },
        _sum: { payoutAmount: true },
      }),
    ]);

    // The payee sees that a payout is on hold, never why (api#609).
    const holds = await PayoutHoldRepo.activeFor(
      payouts.map((p) => p.id),
      [providerId],
    );
    const accountHeld = holds.some((h) => h.userId === providerId);
    const heldPayouts = new Set(holds.map((h) => h.payoutId));

    const rows = await Promise.all(
      payouts.map(async ({ reversalError: _adminOnly, ...p }) => {
        const waits =
          p.status === PayoutStatus.pending ||
          p.failureReason === PayoutFailureReason.not_onboarded;
        const now = waits ? await PayoutEligibilityRepo.of(p) : null;
        return {
          ...p,
          // As the booking is now: it may have moved since the row was made.
          eligibleAt: now ? now.eligibleAt : p.eligibleAt,
          delayReason: now?.delay ?? null,
          onHold:
            p.status !== PayoutStatus.paid &&
            (accountHeld || heldPayouts.has(p.id)),
        };
      }),
    );

    return {
      payouts: rows,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
      totals: {
        paid:
          paidTotal._sum.payoutAmount
            ?.sub(paidTotal._sum.reversedAmount ?? 0)
            .toNumber() ?? 0,
        pending: pendingTotal._sum.payoutAmount?.toNumber() ?? 0,
      },
    };
  }

  /**
   * The gear and service bookings a Foxer is still to be paid for: they have no
   * payout yet, because they complete when it is due (api#984). Each says when
   * that is, and why it waits.
   */
  static async getUpcomingForProvider(providerId: string, take = 100) {
    const status = {
      in: [
        ItemBookingStatus.confirmed,
        ItemBookingStatus.active,
        ItemBookingStatus.disputed,
      ],
    };
    const [gear, services] = await Promise.all([
      prisma.assetBooking.findMany({
        where: { status, asset: { ownerId: providerId } },
        include: { asset: { select: { name: true } } },
        orderBy: { endDate: "asc" },
        take,
      }),
      prisma.serviceBooking.findMany({
        where: { status, service: { ownerId: providerId } },
        include: { service: { select: { name: true } }, sessions: true },
        orderBy: { scheduledDate: "asc" },
        take,
      }),
    ]);
    const all = [
      ...gear.map((b) => ({
        kind: "asset" as const,
        b,
        name: b.asset.name,
        endsAt: b.endDate,
      })),
      ...services.map((b) => ({
        kind: "service" as const,
        b,
        name: b.service.name,
        endsAt: serviceEndsAt(b),
      })),
    ];
    const rows = await Promise.all(
      all.map(async ({ kind, b, name, endsAt }) => {
        const due = await this.itemDue(kind, b.id);
        if (!due || !this.isPayable(due.amount)) return null;
        const { eligibleAt, delay } = await PayoutEligibilityRepo.of(due);
        return {
          kind,
          bookingId: b.id,
          name,
          amount: due.amount,
          currency: await PayableRepo.chargedCurrency(b.id),
          endsAt,
          customerConfirmedAt: b.customerConfirmedAt,
          eligibleAt,
          delayReason: delay,
        };
      }),
    );
    return rows
      .filter((r) => r !== null)
      .sort((x, y) => x.endsAt.getTime() - y.endsAt.getTime());
  }

  /**
   * Fires the actual Stripe Transfer for an existing (pending) Payout row.
   * Never throws: a failure is recorded on the row (`failureReason`,
   * `failureMessage`) or logged, never raised to the caller.
   *
   * `paymentReference` is the client's payment this payout is funded from
   * (a PaymentIntent `pi_…`, or a charge `ch_…`/`py_…`). It is resolved to a
   * charge once and stored as `sourceChargeId`, which the transfer names as
   * its `source_transaction`: the transfer then waits for that charge's funds
   * to settle instead of failing on the platform's available balance (api#363).
   */
  static async fireTransfer(
    payoutId: string,
    opts: { paymentReference?: string | null } = {},
  ): Promise<void> {
    try {
      // Whoever sends it, what was refunded comes off first: before it existed
      // (api#929), or in a try that stopped half way.
      await this.applyDeductions(payoutId);
      await this.attemptTransfer(payoutId, opts.paymentReference ?? null);
    } catch (e: unknown) {
      // Only database errors reach here; Stripe errors are recorded on the
      // row. A payout left `pending` this way is listed for admins and its
      // next attempt first checks whether a transfer was already sent.
      console.error(
        `Payout ${payoutId}: transfer attempt aborted: ${(e as Error).message ?? "unknown error"}`,
      );
    }
  }

  private static async attemptTransfer(
    payoutId: string,
    paymentReference: string | null,
  ): Promise<void> {
    const open = await PayoutSendRepo.open(payoutId);
    if (open) return this.resumeSend(open);

    let payout = await prisma.payout.findUnique({
      where: { id: payoutId },
      include: { providerUser: { include: { paymentAccount: true } } },
    });
    if (!payout) return;
    if (payout.status !== PayoutStatus.pending) return; // already paid or failed, don't retry blindly
    // Read again at each send: a row from before payouts had a currency says
    // PHP whatever its client paid in (api#785).
    const currency = await PayableRepo.chargedCurrency(payout.sourceId);
    if (!this.isPayable(payout.payoutAmount, currency)) {
      // Stripe refuses a ₱0 transfer. New ₱0 payouts aren't created
      // (payTogether); this covers rows created before that, which stay as
      // they are rather than being marked paid with no transfer.
      console.warn(
        `Payout ${payoutId}: amount ${payout.payoutAmount.toString()} is nothing to send`,
      );
      return;
    }

    // An admin hold on this payout or its recipient (api#609): send nothing
    // and write nothing, so the row stays exactly as it was. Checked before
    // any write below; an attempt that got past here before the hold was
    // placed has started and goes on. PayoutHoldSvc sends it on release.
    if (await PayoutHoldRepo.isHeld(payoutId, payout.providerId)) {
      console.warn(`Payout ${payoutId}: on hold, not sent`);
      return;
    }
    // Part of it may have been given back in Stripe's dashboard, and nobody
    // said yet whose part (api#938). `sendWaiting` sends it after that.
    if (await RefundReviewRepo.blocks(payout)) {
      console.warn(`Payout ${payoutId}: waits for a refund to be assigned`);
      return;
    }
    // Every way of sending comes through here, so this is what keeps anyone
    // from being paid early (api#984). The sweep tries it again.
    if (await this.delayed(payout)) return;

    if (!payout.sourceChargeId && paymentReference) {
      const sourceChargeId = await this.resolveChargeId(paymentReference);
      if (sourceChargeId) {
        payout = await prisma.payout.update({
          where: { id: payoutId },
          data: { sourceChargeId },
          include: { providerUser: { include: { paymentAccount: true } } },
        });
      }
    }

    const recipient = payout.providerUser;
    // [MIGRATION-FLAG: Stage 3 Switch] Read stripeAccountId and stripePayoutsEnabled from paymentAccount with fallback
    const stripeAccountId =
      recipient.paymentAccount?.stripeAccountId || recipient.stripeAccountId;
    const stripePayoutsEnabled =
      recipient.paymentAccount?.stripePayoutsEnabled ??
      recipient.stripePayoutsEnabled;

    if (!stripeAccountId || !stripePayoutsEnabled) {
      // Retried by retryNotOnboardedForUser once their account can be paid.
      await prisma.payout.updateMany({
        where: {
          id: payoutId,
          status: PayoutStatus.pending,
          sends: { none: { outcome: null } },
        },
        data: {
          status: PayoutStatus.failed,
          failureReason: PayoutFailureReason.not_onboarded,
          failureMessage: stripeAccountId
            ? "Stripe account can't receive payouts yet"
            : "No Stripe account",
        },
      });
      console.error(
        `Payout ${payoutId} failed: recipient ${recipient.id} has not completed Stripe Connect onboarding`,
      );
      return;
    }

    const settlement = await this.settlementOf(payout.sourceChargeId, currency);
    const started = await PayoutSendRepo.start(payoutId, {
      destination: stripeAccountId,
      currency,
      sourceChargeId: payout.sourceChargeId,
      settlement,
    });
    if (!started) return; // someone else is sending it, or it changed
    const { send, triedBefore } = started;

    // A try from before sends were stored (api#934) may have gone through
    // without being recorded. Sending again would pay twice.
    if (triedBefore) {
      let existing: Stripe.Transfer | null;
      try {
        existing = await this.findSentTransfer(payoutId, payout.sourceId);
      } catch (e: unknown) {
        // Nothing was sent by this try, so the next one may start over.
        await PayoutSendRepo.close(send.id, "refused", {
          error: `Not sent, Stripe couldn't be searched: ${messageOf(e)}`,
        });
        throw e;
      }
      if (existing) return this.recordFound(send, existing);
    }
    await this.send(send, payout.sourceId);
  }

  /**
   * What the client's payment settled at, when that is another currency than
   * they paid in: only that can be transferred. Null: send it as it is. Off
   * unless `PAYOUTS_IN_SETTLED_CURRENCY=1`. Throws when Stripe can't say, so
   * the payout waits and is tried again.
   */
  private static async settlementOf(
    chargeId: string | null,
    currency: string,
  ): Promise<Settlement | null> {
    if (process.env.PAYOUTS_IN_SETTLED_CURRENCY !== "1" || !chargeId) {
      return null;
    }
    const charge = await stripe.charges.retrieve(chargeId, {
      expand: ["balance_transaction"],
    });
    const settled = charge.balance_transaction;
    if (!settled || typeof settled === "string") {
      throw new Error(`charge ${chargeId} hasn't settled yet`);
    }
    if (settled.currency.toUpperCase() === currency) return null;
    if (charge.currency.toUpperCase() !== currency) {
      throw new Error(
        `charge ${chargeId} was paid in ${charge.currency}, not ${currency}`,
      );
    }
    return {
      charged: charge.amount,
      settled: settled.amount,
      currency: settled.currency.toUpperCase(),
    };
  }

  /**
   * Goes on with a send whose outcome isn't known (api#934). Stripe is searched
   * first; a repeat then uses the same key and values, so it can't be a second
   * transfer. Does nothing while another try may still get its answer.
   */
  private static async resumeSend(open: PayoutSend): Promise<void> {
    const send = await PayoutSendRepo.takeOver(open.id);
    if (!send) return;
    const payout = await prisma.payout.findUniqueOrThrow({
      where: { id: send.payoutId },
    });
    let existing: Stripe.Transfer | null;
    try {
      existing = await this.findSentTransfer(payout.id, payout.sourceId);
    } catch (e: unknown) {
      await this.noAnswer(send, e);
      return;
    }
    if (existing) return this.recordFound(send, existing);
    if (payout.status !== PayoutStatus.pending) {
      // Cancelled meanwhile, and Stripe never made it.
      await PayoutSendRepo.close(send.id, "dropped");
      return;
    }
    if (await PayoutHoldRepo.isHeld(payout.id, payout.providerId)) {
      await PayoutSendRepo.unanswered(send, "On hold");
      return;
    }
    const { delay } = await PayoutEligibilityRepo.of(payout);
    if (delay) {
      await PayoutSendRepo.unanswered(send, `Not sent yet: ${delay}`);
      return;
    }
    await this.send(send, payout.sourceId);
  }

  /** Not to be sent yet; written on the row, for the sweep and its payee. */
  private static async delayed(payout: Payout): Promise<PayoutDelay | null> {
    const { eligibleAt, delay } = await PayoutEligibilityRepo.of(payout);
    if (!delay) return null;
    // Also moves it to the back of the sweep's queue.
    await prisma.payout.updateMany({
      where: { id: payout.id, status: PayoutStatus.pending },
      data: { eligibleAt },
    });
    return delay;
  }

  /** Asks Stripe for the transfer, exactly as it was stored. */
  private static async send(
    send: PayoutSend,
    transferGroup: string,
  ): Promise<void> {
    const { payoutId } = send;
    let transfer: Stripe.Transfer;
    try {
      transfer = await stripe.transfers.create(
        {
          amount: sentUnits(send),
          currency: (send.settledCurrency ?? send.currency).toLowerCase(),
          destination: send.destination,
          transfer_group: transferGroup,
          metadata: { payoutId },
          ...(send.sourceChargeId && {
            source_transaction: send.sourceChargeId,
          }),
        },
        { idempotencyKey: send.idempotencyKey },
      );
    } catch (e: unknown) {
      const message = messageOf(e);
      // A wrong API key says nothing about an earlier try of the same send.
      const { statusCode } = e as { statusCode?: number };
      const aboutThisTry =
        send.tries > 1 && (statusCode === 401 || statusCode === 403);
      if (!isStripeRefusal(e) || isIdempotencyMismatch(e) || aboutThisTry) {
        await this.noAnswer(send, e);
        return;
      }
      await PayoutSendRepo.close(send.id, "refused", { error: message });
      // The charge can't fund this transfer (already transferred or refunded
      // past this amount, another currency…). Fall back to the platform
      // balance, which is how every transfer worked before api#363.
      if (
        send.sourceChargeId &&
        (e as { param?: string }).param === "source_transaction"
      ) {
        console.warn(
          `Payout ${payoutId}: charge ${send.sourceChargeId} can't fund the transfer; using the platform balance`,
        );
        const again = await PayoutSendRepo.start(payoutId, {
          destination: send.destination,
          currency: send.currency,
          sourceChargeId: null,
          // At the same rate.
          settlement: send.settledCurrency
            ? {
                charged: toStripeAmount(send.amount.toNumber(), send.currency),
                settled: sentUnits(send),
                currency: send.settledCurrency,
              }
            : null,
        });
        if (again) await this.send(again.send, transferGroup);
        return;
      }
      await prisma.payout.updateMany({
        where: {
          id: payoutId,
          status: PayoutStatus.pending,
          sends: { none: { outcome: null } },
        },
        data: {
          status: PayoutStatus.failed,
          failureReason: PayoutFailureReason.stripe_error,
          failureMessage: message.slice(0, 500),
        },
      });
      console.error(`Payout ${payoutId} Stripe transfer failed: ${message}`);
      return;
    }
    // The money has moved. If recording it fails, the send stays open, and the
    // sweep finds this transfer instead of making another.
    await this.recordSent(send, transfer.id, send.amount);
  }

  /** Not a failure: the transfer may have been made, so nothing new is sent. */
  private static async noAnswer(send: PayoutSend, e: unknown): Promise<void> {
    const message = messageOf(e);
    console.error(
      `[PAYMENT-ATTENTION] Payout ${send.payoutId}: no clear answer from Stripe for transfer ${send.idempotencyKey}: ${message}`,
    );
    await PayoutSendRepo.unanswered(send, message.slice(0, 500));
    await prisma.payout.updateMany({
      where: { id: send.payoutId, status: PayoutStatus.pending },
      data: {
        failureMessage:
          "Stripe gave no clear answer; it is checked again by itself",
      },
    });
  }

  private static async recordFound(
    send: PayoutSend,
    found: Stripe.Transfer,
  ): Promise<void> {
    await this.recordSent(
      send,
      found.id,
      found.amount && found.amount !== sentUnits(send)
        ? fromTransferUnits(found.amount, asPayout(send))
        : send.amount,
    );
    if (!(found.amount_reversed > 0)) return;
    // Taken back at Stripe before we knew of it: the recipient kept the rest.
    await prisma.payout.updateMany({
      where: {
        id: send.payoutId,
        status: PayoutStatus.paid,
        providerReference: found.id,
        reversedAmount: 0,
      },
      data: {
        reversedAmount: fromTransferUnits(
          found.amount_reversed,
          asPayout(send),
        ),
        reversalError: `Transfer ${found.id} was already reversed at Stripe when it was found; check what the recipient is still owed`,
      },
    });
  }

  /** The send closes only once its transfer is recorded, or taken back. */
  private static async recordSent(
    send: PayoutSend,
    transferId: string,
    sent: Prisma.Decimal,
  ): Promise<void> {
    if (await this.markPaid(send.payoutId, transferId, sent)) {
      await PayoutSendRepo.close(send.id, "sent", { transferId });
    } else {
      await PayoutSendRepo.unanswered(
        send,
        `Transfer ${transferId} still has to be taken back`,
      );
    }
  }

  /**
   * The sweep's (jobs/payout-sweep.job.ts): sends with no answer, and payouts a
   * stopped process never sent. Never throws.
   */
  static async finishSends(take: number): Promise<void> {
    const ids = new Set([
      ...(await PayoutSendRepo.unfinished(take)),
      ...(await PayoutSendRepo.leftBehind(take)),
    ]);
    for (const id of ids) await this.fireTransfer(id);
  }

  /**
   * The transfer Stripe made for this payout, if any, whichever account it went
   * to: the recipient may have changed theirs since.
   */
  private static async findSentTransfer(
    payoutId: string,
    transferGroup: string,
  ): Promise<Stripe.Transfer | null> {
    let after: string | undefined;
    for (;;) {
      const page = await stripe.transfers.list({
        transfer_group: transferGroup,
        limit: 100,
        ...(after && { starting_after: after }),
      });
      const mine = page.data.find((t) => t.metadata?.payoutId === payoutId);
      if (mine) return mine;
      if (!page.has_more || page.data.length === 0) return null;
      after = page.data[page.data.length - 1].id;
    }
  }

  /**
   * Records a sent transfer, but only on a payout that is still `pending`.
   * A cancellation can land while the transfer is in flight
   * (`reversePayoutForSource` then marks the row `source_refunded`); writing
   * `paid` over that would pay a cancelled line, so the transfer is reversed
   * instead and the row stays unpayable. A refund that only lowered it takes
   * back the difference to what was [sent] (api#928). False when it still has
   * to be taken back.
   */
  private static async markPaid(
    payoutId: string,
    transferId: string,
    sent: Prisma.Decimal,
  ): Promise<boolean> {
    try {
      await prisma.payout.update({
        // An item refund can arrive while Stripe is sending the transfer.
        // Preserve the debt and record the transfer for manual recovery.
        where: {
          id: payoutId,
          OR: [
            { status: PayoutStatus.pending, payoutAmount: { gte: sent } },
            { status: PayoutStatus.failed, itemRefundAmount: { not: null } },
          ],
        },
        data: {
          status: PayoutStatus.paid,
          providerReference: transferId,
          paidAt: new Date(),
          failureReason: null,
          failureMessage: null,
        },
      });
      return true;
    } catch (e: unknown) {
      if (
        !(e instanceof Prisma.PrismaClientKnownRequestError) ||
        e.code !== "P2025"
      ) {
        throw e;
      }
      const row = await prisma.payout.findUnique({
        where: { id: payoutId },
        select: { status: true, providerReference: true },
      });
      if (!row) return true;
      if (row.status === PayoutStatus.paid) {
        if (row.providerReference === transferId) return true;
        console.error(
          `[PAYMENT-ATTENTION] Payout ${payoutId} was paid by ${row.providerReference}; taking back a second transfer ${transferId}`,
        );
        return this.reverseSentTransfer(payoutId, transferId);
      }
      if (await PayoutDeductionRepo.paidMore(payoutId, transferId, sent)) {
        await this.applyDeductions(payoutId);
        return true;
      }
      return this.reverseSentTransfer(payoutId, transferId);
    }
  }

  /**
   * Pulls back, in full, a transfer that went out for a payout whose line was
   * cancelled or refunded, and keeps its id on the row. Never throws on a
   * Stripe error: a refused reversal is logged and noted on the row for manual
   * reconciliation, and one with no answer returns false, to be asked again. One idempotency key per transfer, so the two callers
   * (a late `markPaid`, `reversePayoutForSource`) can't reverse it twice.
   */
  private static async reverseSentTransfer(
    payoutId: string,
    transferId: string,
  ): Promise<boolean> {
    let reversed = false;
    let settled = true;
    try {
      await stripe.transfers.createReversal(
        transferId,
        {},
        { idempotencyKey: `payout:${payoutId}:reversal:${transferId}` },
      );
      reversed = true;
    } catch (e: unknown) {
      settled = isStripeRefusal(e) && !isPassingRefusal(e);
      console.error(
        `Payout ${payoutId}: transfer ${transferId} went out after its line was cancelled, and reversing it failed: ${(e as Error).message ?? "unknown error"}`,
      );
    }
    await prisma.payout.updateMany({
      where: { id: payoutId, status: { not: PayoutStatus.paid } },
      data: {
        // Named once it is settled: until then it is looked for again.
        ...(settled && { providerReference: transferId }),
        failureMessage: reversed
          ? "The booking line was cancelled while the transfer was being sent; the transfer was reversed"
          : settled
            ? "The booking line was cancelled while the transfer was being sent; reversing the transfer failed, reconcile it in Stripe"
            : "The booking line was cancelled while the transfer was being sent; reversing the transfer is tried again by itself",
      },
    });
    return settled;
  }

  /** Whether an amount is at least the smallest unit Stripe transfers. */
  private static isPayable(
    amount: Prisma.Decimal | number,
    currency = DEFAULT_CURRENCY,
  ): boolean {
    const value = amount instanceof Prisma.Decimal ? amount.toNumber() : amount;
    return toStripeAmount(value, currency) > 0;
  }

  /**
   * The charge behind a payment reference: a charge id as is, or a
   * PaymentIntent's latest charge. Null when it can't be found; the transfer
   * then draws on the platform balance.
   */
  static async resolveChargeId(
    paymentReference: string | null | undefined,
  ): Promise<string | null> {
    if (!paymentReference) return null;
    if (
      paymentReference.startsWith("ch_") ||
      paymentReference.startsWith("py_")
    ) {
      return paymentReference;
    }
    if (!paymentReference.startsWith("pi_")) return null;
    try {
      const intent = await stripe.paymentIntents.retrieve(
        paymentReference,
        {},
        CHARGE_LOOKUP,
      );
      const charge = intent.latest_charge;
      return typeof charge === "string" ? charge : (charge?.id ?? null);
    } catch (e: unknown) {
      console.error(
        `Couldn't resolve the charge of ${paymentReference}: ${(e as Error).message ?? "unknown error"}`,
      );
      return null;
    }
  }

  /**
   * Retry one payout (admin). A `failed` payout goes back to `pending` and is
   * fired; a `pending` one (an attempt that couldn't record its result) is
   * fired again, which first checks Stripe for a transfer already sent.
   * Refuses a paid payout and one whose source was cancelled or refunded.
   */
  static async retryPayout(payoutId: string, actor: AuditActor) {
    const payout = await prisma.payout.findUnique({ where: { id: payoutId } });
    if (!payout) throw notFound("Payout");
    const audit = (outcome: "allowed" | "refused", why?: string) =>
      recordAudit({
        actorId: actor.userId,
        actorEmail: actor.email,
        action: "payout.retry",
        targetId: payout.providerId,
        outcome,
        metadata: {
          payoutId,
          previousStatus: payout.status,
          previousFailureReason: payout.failureReason,
          amount: payout.payoutAmount.toString(),
          ...(why ? { refusedBecause: why } : {}),
        },
      });
    if (payout.status === PayoutStatus.paid) {
      await audit("refused", "already_paid");
      throw conflict(
        "This payout has already been paid",
        "PAYOUT_ALREADY_PAID",
      );
    }
    if (payout.failureReason === PayoutFailureReason.source_refunded) {
      await audit("refused", "source_refunded");
      throw conflict(
        "This payout's booking line was cancelled or refunded, so it can't be paid",
        "PAYOUT_SOURCE_REFUNDED",
      );
    }
    // A held payout isn't retried; releasing the hold sends it (api#609).
    if (await PayoutHoldRepo.isHeld(payout.id, payout.providerId)) {
      await audit("refused", "on_hold");
      throw conflict(
        "This payout is on hold; release the hold to send it",
        "PAYOUT_ON_HOLD",
      );
    }
    if (await RefundReviewRepo.blocks(payout)) {
      await audit("refused", "refund_unassigned");
      throw conflict(
        "A refund made in Stripe's dashboard may be for this payout. Say what it was for first",
        "PAYOUT_REFUND_UNASSIGNED",
      );
    }
    const { eligibleAt, delay } = await PayoutEligibilityRepo.of(payout);
    if (delay) {
      await audit("refused", delay);
      throw conflict(
        `This payout can't be sent yet (${delay.replace(/_/g, " ")})${eligibleAt ? `. Its waiting period ends ${eligibleAt.toISOString()}` : ""}`,
        "PAYOUT_NOT_ELIGIBLE",
      );
    }
    const open = await PayoutSendRepo.open(payoutId);
    if (open && open.leaseUntil > new Date()) {
      await audit("refused", "being_sent");
      throw conflict(
        "This payout is being sent. If Stripe doesn't answer, it is checked again by itself",
        "PAYOUT_BEING_SENT",
      );
    }
    if (!this.isPayable(payout.payoutAmount, payout.currency)) {
      await audit("refused", "zero_amount");
      throw conflict(
        "This payout is ₱0, so there is nothing to send",
        "PAYOUT_ZERO_AMOUNT",
      );
    }
    await audit("allowed");
    if (payout.status === PayoutStatus.failed) {
      await prisma.payout.updateMany({
        where: {
          id: payoutId,
          status: PayoutStatus.failed,
          itemRefundAmount: null,
          // As read: a refund that voided it meanwhile wins (api#928).
          failureReason: payout.failureReason,
        },
        data: {
          status: PayoutStatus.pending,
          failureReason: null,
          failureMessage: null,
        },
      });
    }
    await this.fireTransfer(payoutId);
    return prisma.payout.findUnique({ where: { id: payoutId } });
  }

  /**
   * After a recipient's Connect account can receive payouts
   * (`account.updated`), pay what failed only because it couldn't.
   * Returns how many were retried.
   */
  static async retryNotOnboardedForUser(userId: string): Promise<number> {
    const waiting = await prisma.payout.findMany({
      where: {
        providerId: userId,
        status: PayoutStatus.failed,
        failureReason: PayoutFailureReason.not_onboarded,
        // A ₱0 row from before payTogether skipped them: nothing to send.
        payoutAmount: { gt: 0 },
      },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    let retried = 0;
    for (const { id } of waiting) {
      const reset = await prisma.payout.updateMany({
        where: {
          id,
          status: PayoutStatus.failed,
          failureReason: PayoutFailureReason.not_onboarded,
        },
        data: {
          status: PayoutStatus.pending,
          failureReason: null,
          failureMessage: null,
        },
      });
      if (reset.count === 0) continue; // changed meanwhile (refunded, retried)
      await this.fireTransfer(id);
      retried++;
    }
    return retried;
  }

  /** Admin list of payouts by status (default `failed`), newest first. */
  static async listForAdmin(params: {
    status?: PayoutStatus;
    failureReason?: PayoutFailureReason;
    page: number;
    limit: number;
  }) {
    // With no filter: everything that needs an admin, which includes a paid
    // payout whose reversal Stripe refused, and a transfer Stripe still gives
    // no answer about after a repeat (api#934).
    const where: Prisma.PayoutWhereInput =
      params.status || params.failureReason
        ? {
            status: params.status ?? PayoutStatus.failed,
            ...(params.failureReason
              ? { failureReason: params.failureReason }
              : {}),
          }
        : {
            OR: [
              { status: PayoutStatus.failed },
              { reversalError: { not: null } },
              { sends: { some: { outcome: null, tries: { gt: 1 } } } },
            ],
          };
    const [payouts, total] = await Promise.all([
      prisma.payout.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (params.page - 1) * params.limit,
        take: params.limit,
        include: {
          providerUser: { select: { id: true, name: true, email: true } },
        },
      }),
      prisma.payout.count({ where }),
    ]);
    // Admins see any active hold on the payout or its account, with why.
    const holds = await PayoutHoldRepo.activeFor(
      payouts.map((p) => p.id),
      payouts.map((p) => p.providerId),
    );
    return {
      payouts: payouts.map((p) => {
        const hold =
          holds.find((h) => h.payoutId === p.id) ??
          holds.find((h) => h.userId === p.providerId);
        return {
          ...p,
          hold: hold
            ? {
                id: hold.id,
                scope: hold.payoutId ? "payout" : "account",
                reason: hold.reason,
                placedAt: hold.placedAt,
                placedBy: hold.placedBy,
              }
            : null,
        };
      }),
      pagination: {
        page: params.page,
        limit: params.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / params.limit)),
      },
    };
  }

  /**
   * Takes [refundedAmount] off a payout after its source is cancelled or
   * refunded (api#928, api#929). Never throws for the caller to handle: a refund
   * must still go through, so what goes wrong is logged, and the sweep
   * (`settleOpenDeductions`) finishes it.
   *
   * - No payout yet: remembered, and taken off when it is made.
   * - Not sent yet: lowered by that much. Only when nothing is left is it
   *   `source_refunded`, which is never paid. A transfer still on its way is
   *   corrected by `markPaid`.
   * - Sent: that much of the transfer is reversed, up to what is left of it.
   */
  static async reversePayoutForSource(
    sourceId: string,
    refundedAmount: Prisma.Decimal | number,
    /**
     * Which payout on this source: an investor's revenue-share payout shares
     * the owner's `sourceId`, so callers that know the recipient pass it. `key`
     * names what it is for, so the same refund never takes it off twice.
     */
    target: {
      providerId?: string;
      sourceType?: PayoutSourceType;
      key?: string;
    } = {},
  ): Promise<void> {
    const { key = randomUUID() } = target;
    let { providerId, sourceType } = target;
    if (!providerId || !sourceType) {
      const payout = await prisma.payout.findFirst({
        where: { sourceId, providerId, sourceType },
      });
      if (!payout) return;
      ({ providerId, sourceType } = payout);
    }
    await PayoutDeductionRepo.record([
      {
        key,
        providerId,
        sourceType,
        sourceId,
        amount: new Prisma.Decimal(refundedAmount),
      },
    ]);
    await this.settleDeductions({ providerId, sourceType, sourceId });
  }

  /** Takes what is open off one payout, if it exists yet. */
  static async settleDeductions(of: {
    providerId: string;
    sourceType: PayoutSourceType;
    sourceId: string;
  }): Promise<void> {
    const payouts = await prisma.payout.findMany({
      where: {
        OR: [
          of,
          // Investors give back their part of it (api#937).
          ...(SHARED_WITH_INVESTORS.includes(of.sourceType)
            ? [
                {
                  sourceId: of.sourceId,
                  sourceType: PayoutSourceType.investor_revenue_share,
                },
              ]
            : []),
        ],
      },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    // One that fails doesn't keep the others from giving back theirs.
    const done = await Promise.allSettled(
      payouts.map((p) => this.applyDeductions(p.id)),
    );
    for (const d of done) if (d.status === "rejected") throw d.reason;
  }

  /** The sweep's: deductions that were interrupted, or got no answer. */
  static async settleOpenDeductions(take: number): Promise<void> {
    for (const id of await PayoutDeductionRepo.payoutsWithOpen(take)) {
      await this.applyDeductions(id).catch((e) =>
        console.error(`Payout ${id}: couldn't take off its refunds`, e),
      );
    }
  }

  private static async applyDeductions(payoutId: string): Promise<void> {
    const of = await prisma.payout.findUnique({
      where: { id: payoutId },
      select: { sourceType: true, sourceId: true },
    });
    // Before it is shared: an investor's is on the same booking.
    if (
      of?.sourceType === PayoutSourceType.event_host_markup ||
      of?.sourceType === PayoutSourceType.investor_revenue_share
    ) {
      await PayoutDeductionRepo.dropUncounted(of.sourceId, (lines) =>
        this.linesWithCommission(of.sourceId, lines),
      );
    }
    const done = await PayoutDeductionRepo.apply(payoutId);
    if (done.kind === "maybeSent") {
      // An earlier attempt may have sent a transfer and failed to record it
      // (the row stayed pending). Find it by its payout id and pull it back.
      const payout = await prisma.payout.findUniqueOrThrow({
        where: { id: payoutId },
      });
      if (await this.reverseUnrecordedTransfer(payout)) {
        await PayoutDeductionRepo.searched(done.deductionIds);
      }
    }
    if (done.kind !== "reverse") return;
    for (const r of done.reversals) await this.reversePart(payoutId, r);
  }

  /**
   * Which of [lines] the Event Foxer's payout for a booking has commission of:
   * the ones that were delivered, or whose replacement was. The same lines
   * `eventFoxerCommission` adds up.
   */
  private static async linesWithCommission(
    bookingId: string,
    lines: string[],
  ): Promise<Set<string>> {
    const select = { select: { id: true, status: true, included: true } };
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
      select: {
        eventId: true,
        assetTransactions: select,
        serviceTransactions: select,
        venueTransactions: select,
      },
    });
    if (!booking) return new Set(lines);
    const paid = new Set(
      [
        ...booking.assetTransactions,
        ...booking.serviceTransactions,
        ...booking.venueTransactions,
      ]
        .filter((tx) => tx.included && !UNPAID_LINE_STATUSES.has(tx.status))
        .map((tx) => tx.id),
    );
    const swaps = [...(await appliedSwaps(booking.eventId)).values()];
    return new Set(
      lines.filter((line) => {
        let current = line;
        // Oldest swap first, so this follows the line to its last one.
        for (const s of swaps) if (s.from === current) current = s.to;
        return paid.has(current);
      }),
    );
  }

  /** Reverses part of a sent transfer at Stripe, once. */
  private static async reversePart(
    payoutId: string,
    r: Reversal,
  ): Promise<void> {
    try {
      const dashboardReversals = (
        await stripe.transfers.listReversals(r.transferId, { limit: 100 })
      ).data.filter(
        (reversal) =>
          !reversal.metadata?.deductionId && reversal.amount === r.units,
      );
      const recorded = await PayoutDeductionRepo.recordedOutsideReversalIds(
        payoutId,
        dashboardReversals.map(({ id }) => id),
      );
      const outside = dashboardReversals.filter(({ id }) => !recorded.has(id));
      if (outside.length === 1) {
        const recorded = await PayoutDeductionRepo.reversedOutside(
          payoutId,
          outside[0].id,
          r.amount,
        );
        if (recorded) return;
        if (!(await PayoutDeductionRepo.hasOpenDeduction(r.deductionId)))
          return;
      }
      if (outside.length > 1) {
        await PayoutDeductionRepo.ambiguousOutside(
          payoutId,
          r,
          `More than one dashboard transfer reversal matches ${r.amount.toString()} ${r.currency}; an admin must reconcile the Stripe reversals.`,
        );
        return;
      }
      // Stripe forgets a key after a day, so a repeat looks for it first.
      const made =
        r.triedBefore &&
        (
          await stripe.transfers.listReversals(r.transferId, { limit: 100 })
        ).data.some((x) => x.metadata?.deductionId === r.deductionId);
      if (!made) {
        await stripe.transfers.createReversal(
          r.transferId,
          {
            amount: r.units,
            metadata: { deductionId: r.deductionId },
          },
          {
            idempotencyKey: `payout-deduction:${r.deductionId}:${r.refusals}`,
          },
        );
      }
    } catch (e: unknown) {
      const message = (e as Error).message ?? "unknown error";
      const refused = isStripeRefusal(e);
      const passes = refused && isPassingRefusal(e);
      console.error(
        `Payout reversal ${refused ? "refused" : "unanswered"} for ${payoutId} (transfer ${r.transferId}): ${message}`,
      );
      const what = `Reversing ${r.amount.toString()} ${r.currency} of transfer ${r.transferId}`;
      if (refused && !passes) {
        await PayoutDeductionRepo.refused(
          payoutId,
          r,
          `${what} failed, reconcile it in Stripe: ${message}`,
        );
      } else {
        await PayoutDeductionRepo.later(
          payoutId,
          r,
          `${what} ${passes ? "was refused" : "got no answer"} and is tried again by itself: ${message}`,
          passes,
        );
      }
      return;
    }
    await PayoutDeductionRepo.reversed(payoutId, r);
  }

  /** Never throws. False when Stripe has to be asked again. */
  private static async reverseUnrecordedTransfer(payout: {
    id: string;
    sourceId: string;
  }): Promise<boolean> {
    try {
      const sent = await this.findSentTransfer(payout.id, payout.sourceId);
      return !sent || (await this.reverseSentTransfer(payout.id, sent.id));
    } catch (e: unknown) {
      console.error(
        `Payout ${payout.id}: couldn't check Stripe for a transfer sent before its line was cancelled: ${(e as Error).message ?? "unknown error"}`,
      );
      return false;
    }
  }

  /**
   * Records all of [orders] before sending any, so a refund that comes in
   * between finds everyone it is shared by (api#937), and a stopped process
   * leaves none out. Recording the same ones again changes nothing: they are
   * unique by (sourceType, sourceId, providerId), so nobody is paid twice.
   */
  private static async payTogether(
    orders: PayoutOrder[],
    of: { kind: BookingKind; id: string },
  ): Promise<void> {
    // Nothing to pay (a Direct venue booking's ₱0 EventFoxer markup, a
    // commission on lines that were never charged): no row, since Stripe
    // would refuse the transfer and it would sit in the admin list.
    const due = orders.filter((o) => this.isPayable(o.amount));
    if (due.length === 0) return;
    // Kept with the payout, so the sweep funds it from the same charge.
    const charges = new Map<string, string | null>();
    for (const { paymentReference: ref } of due) {
      if (ref && !charges.has(ref)) {
        charges.set(ref, await this.resolveChargeId(ref));
      }
    }
    const rows = await Promise.all(
      due.map(async ({ paymentReference, amount, ...to }) => ({
        ...to,
        allocationAmount: amount,
        payoutAmount: amount,
        currency: await PayableRepo.chargedCurrency(to.sourceId),
        sourceChargeId: charges.get(paymentReference ?? "") ?? null,
        autoSend: true,
        eligibleAt: (await PayoutEligibilityRepo.of(to)).eligibleAt,
      })),
    );
    // Asked again when it is sent, if Stripe didn't answer now.
    const refs = new Map(
      due.map((o) => [payoutKey(o), o.paymentReference ?? null]),
    );
    // One statement: all of them or none. In one order, so two at once wait
    // for each other instead of blocking.
    rows.sort((a, b) => (payoutKey(a) < payoutKey(b) ? -1 : 1));
    // The mark goes with them: a stop while they are sent must not work out
    // who is paid a second time (api#965). The sweep sends what is left.
    await prisma.$transaction([
      prisma.payout.createMany({ data: rows, skipDuplicates: true }),
      this.dueTable(of.kind).updateMany({
        where: { id: of.id },
        data: { payoutsDueAt: null },
      }),
    ]);
    const payouts = await prisma.payout.findMany({
      where: {
        OR: rows.map(({ providerId, sourceType, sourceId }) => ({
          providerId,
          sourceType,
          sourceId,
        })),
      },
      select: { id: true, providerId: true, sourceType: true, sourceId: true },
    });
    await Promise.all(
      payouts.map((p) =>
        this.fireTransfer(p.id, { paymentReference: refs.get(payoutKey(p)) }),
      ),
    );
  }

  /**
   * Pure computation shared by both payout-computing entry points in this
   * codebase (this file's `createPayoutsForEventBooking`, and
   * `payment/payout.service.ts`'s invoice-driven `allocatePayouts`) — the
   * two differ in how they arrive at a resource owner's gross payout amount
   * (raw `agreedPrice` here vs subtracting platform/gateway fees there), but
   * once that amount exists, splitting it with an investor is the same
   * arithmetic either way. Extracted so that arithmetic exists in one place
   * instead of being copied per caller.
   *
   * Splits `ownerAmount` between the resource owner (venue mayor / event
   * organizer) and any active investor(s) who pledged capital against that
   * same venue/event with a `revenueSharePercent` — a revenue-share
   * agreement between the investor and the resource owner, not a platform
   * fee, so it comes out of the owner's own cut rather than the citizen's
   * total or the platform's fee. Combined investor shares are capped at
   * 100% so the owner's remaining cut never goes negative.
   *
   * Only investments the owner accepted count (api#537): without
   * `ownerAcceptedAt` an investor takes nothing, however its share was set.
   * A share the owner withdrew (api#630, ADR 0014) still counts for a
   * booking paid before its `shareEndsAt`, and not for one paid at or after
   * it. `paidAt` is when the booking was paid; callers without one get "now",
   * which is never earlier than the payment.
   *
   * Shares are rounded down to what [currency] can pay and the owner keeps the
   * rest, so together they are never more than `ownerAmount`.
   *
   * Read-only: does not create or fire any Payout. Callers own that, since
   * one fires a Stripe transfer immediately (`payTogether`) and the other
   * defers it until after its own DB transaction commits.
   */
  static async resolveInvestorSplit(
    db: {
      partnerInvestment: { findMany: typeof prisma.partnerInvestment.findMany };
    },
    ownerAmount: number,
    target: { targetVenueId: string } | { targetEventId: string },
    paidAt: Date = new Date(),
    currency: string = DEFAULT_CURRENCY,
  ): Promise<{
    ownerAmount: number;
    investorCuts: { partnerId: string; amount: number }[];
  }> {
    const investments = await db.partnerInvestment.findMany({
      where: {
        ...target,
        status: "active",
        revenueSharePercent: { not: null, gt: 0 },
        ownerAcceptedAt: { not: null },
        OR: [{ shareEndsAt: null }, { shareEndsAt: { gt: paidAt } }],
      },
      select: { partnerId: true, revenueSharePercent: true },
    });
    if (investments.length === 0) return { ownerAmount, investorCuts: [] };

    let remainingPercent = 100;
    const whole = new Prisma.Decimal(ownerAmount);
    let remainingOwnerAmount = whole;
    const cuts = new Map<string, Prisma.Decimal>();
    for (const inv of investments) {
      const percent = Math.min(inv.revenueSharePercent!, remainingPercent);
      if (percent <= 0) continue;
      remainingPercent -= percent;
      const cut = whole
        .mul(percent)
        .div(100)
        .toDecimalPlaces(decimalsOf(currency), Prisma.Decimal.ROUND_DOWN);
      remainingOwnerAmount = remainingOwnerAmount.sub(cut);
      // One payout each per source, however many investments they made in it
      // (api#955): the second would be taken for a repeat of the first.
      cuts.set(inv.partnerId, cut.add(cuts.get(inv.partnerId) ?? 0));
    }
    return {
      ownerAmount: remainingOwnerAmount.toNumber(),
      investorCuts: [...cuts].map(([partnerId, amount]) => ({
        partnerId,
        amount: amount.toNumber(),
      })),
    };
  }

  /**
   * `resolveInvestorSplit`, adding the investors' cuts to the booking's other
   * payouts: `payTogether` records and sends them all.
   */
  private static async splitForInvestors(
    amount: number,
    target: { targetVenueId: string } | { targetEventId: string },
    sourceId: string,
    orders: PayoutOrder[],
    paymentReference: string | null,
    paidAt: Date,
  ): Promise<number> {
    const { ownerAmount, investorCuts } = await this.resolveInvestorSplit(
      prisma,
      amount,
      target,
      paidAt,
      await PayableRepo.chargedCurrency(sourceId),
    );
    for (const cut of investorCuts) {
      orders.push({
        providerId: cut.partnerId,
        sourceType: PayoutSourceType.investor_revenue_share,
        // Same sourceId as the owner's own payout for this transaction —
        // the (sourceType, sourceId, providerId) unique constraint still
        // holds because providerId (this investor) differs, and keeping
        // sourceId unqualified means it still points straight at the
        // originating transaction/booking row for later lookups.
        sourceId,
        amount: cut.amount,
        paymentReference,
      });
    }
    return ownerAmount;
  }

  /**
   * Whether a booking's voucher discount is absorbed by the platform (the
   * usual case — admin/platform-wide Promotion, providerId null) or by the
   * provider themselves (their own Promotion, scoped to their own listing).
   * A booking with no voucher at all reads as platform-absorbed (a no-op,
   * since discountAmount is 0 either way).
   */
  static async isProviderFundedDiscount(
    voucherId: string | null,
  ): Promise<boolean> {
    if (!voucherId) return false;
    const voucher = await prisma.voucher.findUnique({
      where: { id: voucherId },
      select: { promotion: { select: { providerId: true } } },
    });
    return voucher?.promotion.providerId != null;
  }

  /**
   * What the owner of a gear or service booking earns by it, and what the
   * client paid for that. A voucher discount is normally absorbed by the
   * platform, not the provider (the rule payment/payout.service.ts documents):
   * `totalAmount` has it taken off, so it is added back. Not when the voucher
   * is the provider's own: they chose to discount their listing.
   */
  static async itemDue(kind: "asset" | "service", bookingId: string) {
    const where = { id: bookingId };
    const owner = { select: { ownerId: true } };
    const [booking, ownerId] =
      kind === "asset"
        ? await prisma.assetBooking
            .findUnique({ where, include: { asset: owner } })
            .then((b) => [b, b?.asset.ownerId] as const)
        : await prisma.serviceBooking
            .findUnique({ where, include: { service: owner } })
            .then((b) => [b, b?.service.ownerId] as const);
    if (!booking || !ownerId) return null;
    const own = await this.isProviderFundedDiscount(booking.voucherId);
    const amount = booking.totalAmount.sub(booking.platformFeeAmount);
    return {
      providerId: ownerId,
      sourceType:
        kind === "asset"
          ? PayoutSourceType.event_asset_transaction
          : PayoutSourceType.event_service_transaction,
      sourceId: booking.id,
      amount: own ? amount : amount.add(booking.discountAmount),
      paid: booking.totalAmount,
      stripePaymentId: booking.stripePaymentId,
    };
  }

  /** Single-recipient payout: the Asset's owner gets totalAmount - platformFeeAmount. */
  static async createPayoutsForAssetBooking(bookingId: string) {
    const due = await this.itemDue("asset", bookingId);
    if (!due) return;
    const { providerId, sourceType, sourceId, amount, stripePaymentId } = due;
    const results = await Promise.allSettled([
      this.payTogether(
        [
          {
            providerId,
            sourceType,
            sourceId,
            amount: amount.toNumber(),
            paymentReference: await this.itemBookingPaymentReference({
              stripePaymentId,
              assetBookingId: bookingId,
            }),
          },
        ],
        { kind: "asset", id: bookingId },
      ),
    ]);
    await this.recorded("asset", bookingId, results);
  }

  /** Single-recipient payout: the Service's owner gets totalAmount - platformFeeAmount (+ any voucher discount, which the platform absorbs — unless the voucher was the provider's own). */
  static async createPayoutsForServiceBooking(bookingId: string) {
    const due = await this.itemDue("service", bookingId);
    if (!due) return;
    const { providerId, sourceType, sourceId, amount, stripePaymentId } = due;
    const results = await Promise.allSettled([
      this.payTogether(
        [
          {
            providerId,
            sourceType,
            sourceId,
            amount: amount.toNumber(),
            paymentReference: await this.itemBookingPaymentReference({
              stripePaymentId,
              serviceBookingId: bookingId,
            }),
          },
        ],
        { kind: "service", id: bookingId },
      ),
    ]);
    await this.recorded("service", bookingId, results);
  }

  /**
   * Whether part of a booking was paid for on its own, by a later change
   * (api#851). Its payout is then more than either charge, and Stripe refuses a
   * transfer larger than the charge it names, so it draws on the balance.
   */
  private static async hasPaidChange(
    of: Pick<
      Prisma.BookingEditRequestWhereInput,
      "assetBookingId" | "serviceBookingId" | "bookingId"
    >,
  ): Promise<boolean> {
    const paid = await prisma.bookingEditRequest.findFirst({
      where: {
        ...of,
        deltaPaymentIntentId: { not: null },
        appliedAt: { not: null },
      },
      select: { id: true },
    });
    return !!paid;
  }

  /**
   * The client's payment for a direct Asset/Service booking: the booking's own
   * PaymentIntent, or else its paid Central Payment row.
   */
  private static async itemBookingPaymentReference(booking: {
    stripePaymentId: string | null;
    assetBookingId?: string;
    serviceBookingId?: string;
  }): Promise<string | null> {
    const { assetBookingId, serviceBookingId } = booking;
    if (await this.hasPaidChange({ assetBookingId, serviceBookingId })) {
      return null;
    }
    if (booking.stripePaymentId) return booking.stripePaymentId;
    const payment = await prisma.payment.findFirst({
      where: {
        ...(booking.assetBookingId
          ? { assetBookingId: booking.assetBookingId }
          : { serviceBookingId: booking.serviceBookingId }),
        status: { in: ["paid", "partially_refunded"] },
        providerReference: { not: null },
      },
      orderBy: { createdAt: "desc" },
      select: { providerReference: true },
    });
    return payment?.providerReference ?? null;
  }

  /**
   * Multi-recipient fan-out for an Event booking: one Payout per included
   * asset/service/venue transaction, plus one to the Host for their markup.
   * The platform's own platformFeeAmount is never paid out — it simply stays
   * in the platform's Stripe balance (Separate Charges and Transfers).
   */
  /**
   * The EventFoxer's commission for a booking (#264 T13.1). On an Event
   * paid through an invoice with the per-line breakdown, the commission the
   * client was actually charged on each line (`chargedLines`, from the
   * invoice), so an item added after booking pays its commission too, a
   * replacement pays the one it took over (api#922), and a
   * line that was never charged (or was rejected or cancelled since) pays
   * none. Otherwise (an older Event, or one paid through an older invoice)
   * the Event's markup, as before. The FoxPassport fee and processing fee
   * are never paid to anyone (T13.2).
   */
  static eventFoxerCommission(
    booking: {
      event: { hostMarkupAmount: Prisma.Decimal };
      assetTransactions: { id: string; status: TransactionStatus }[];
      serviceTransactions: { id: string; status: TransactionStatus }[];
      venueTransactions: { id: string; status: TransactionStatus }[];
    },
    chargedLines: Map<string, EventChargeLine>,
  ): Prisma.Decimal {
    if (chargedLines.size === 0) return booking.event.hostMarkupAmount;
    return [
      ...booking.assetTransactions,
      ...booking.serviceTransactions,
      ...booking.venueTransactions,
    ]
      .filter((tx) => !UNPAID_LINE_STATUSES.has(tx.status))
      .reduce(
        (sum, tx) => sum.add(chargedLines.get(tx.id)?.commission ?? 0),
        new Prisma.Decimal(0),
      );
  }

  /**
   * The lines a booking's paid Event invoice charged, by transaction id, with
   * the ones that replaced them since (api#922).
   */
  private static async chargedLinesForBooking(
    booking: {
      eventId: string;
      assetTransactions: ChargedTx[];
      serviceTransactions: ChargedTx[];
      venueTransactions: ChargedTx[];
    },
    db: AppTransactionClient = prisma,
  ): Promise<Map<string, EventChargeLine>> {
    const lines = [
      ...booking.assetTransactions,
      ...booking.serviceTransactions,
      ...booking.venueTransactions,
    ];
    const ids = lines.map((tx) => tx.id);
    if (ids.length === 0) return new Map();
    const invoice = await db.invoice.findFirst({
      where: {
        status: { in: ["paid", "partially_refunded", "refunded"] },
        items: { some: { sourceId: { in: ids } } },
      },
      orderBy: { createdAt: "desc" },
      select: { platformFeeSnapshot: true },
    });
    const charged = eventBreakdownLines(invoice?.platformFeeSnapshot);
    if (charged.size === 0) return charged;
    return withReplacements(
      charged,
      await appliedSwaps(booking.eventId, undefined, db),
      lines,
    );
  }

  /**
   * When an Event booking was paid, for the revenue-share end date (api#630):
   * the first paid Central Payment on any of its lines. A booking with no such
   * payment (an older Event or a direct venue booking paid through its own
   * PaymentIntent) counts as paid now, at completion, which is never earlier
   * than its real payment, so a withdrawn share is never paid beyond its end.
   */
  private static async eventBookingPaidAt(booking: {
    assetTransactions: { id: string }[];
    serviceTransactions: { id: string }[];
    venueTransactions: { id: string }[];
  }): Promise<Date> {
    const ids = [
      ...booking.assetTransactions,
      ...booking.serviceTransactions,
      ...booking.venueTransactions,
    ].map((tx) => tx.id);
    if (ids.length === 0) return new Date();
    const first = await prisma.payment.findFirst({
      where: {
        status: { in: ["paid", "partially_refunded", "refunded"] },
        paidAt: { not: null },
        invoice: { items: { some: { sourceId: { in: ids } } } },
      },
      orderBy: { paidAt: "asc" },
      select: { paidAt: true },
    });
    return first?.paidAt ?? new Date();
  }

  /**
   * The client's charge behind each line of an Event booking, so each
   * transfer can be funded from the charge that paid for it: the paid
   * Central Payment invoice that charged the line, else the booking's own
   * PaymentIntent (an older Event or a direct venue booking). `latest` funds
   * the EventFoxer's commission, which spans the lines. Values are charge
   * ids (`ch_…`), or null when none could be resolved.
   */
  private static async eventPaymentReferences(booking: {
    stripePaymentId: string | null;
    assetTransactions: { id: string }[];
    serviceTransactions: { id: string }[];
    venueTransactions: { id: string }[];
  }): Promise<{
    byLine: Map<string, string | null>;
    latest: string | null;
  }> {
    const ids = [
      ...booking.assetTransactions,
      ...booking.serviceTransactions,
      ...booking.venueTransactions,
    ].map((tx) => tx.id);
    const byLine = new Map<string, string>();
    let latest: string | null = null;
    if (ids.length > 0) {
      const invoices = await prisma.invoice.findMany({
        where: {
          status: { in: ["paid", "partially_refunded"] },
          items: { some: { sourceId: { in: ids } } },
        },
        orderBy: { createdAt: "asc" },
        select: {
          items: { select: { sourceId: true } },
          payments: {
            where: {
              status: { in: ["paid", "partially_refunded", "refunded"] },
              providerReference: { not: null },
            },
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { providerReference: true },
          },
        },
      });
      // Oldest first, so a line charged again later maps to the later charge.
      for (const invoice of invoices) {
        const ref = invoice.payments[0]?.providerReference;
        if (!ref) continue;
        latest = ref;
        for (const item of invoice.items) byLine.set(item.sourceId, ref);
      }
    }
    latest ??= booking.stripePaymentId;

    // Resolve each PaymentIntent to its charge once here, rather than once
    // per payout in fireTransfer: an Event's lines usually share one payment.
    // A reference that can't be resolved becomes null, so fireTransfer
    // doesn't ask Stripe again and transfers from the balance.
    const charges = new Map<string, string | null>();
    for (const ref of new Set([
      ...byLine.values(),
      ...(latest ? [latest] : []),
    ])) {
      charges.set(ref, await this.resolveChargeId(ref));
    }
    const chargeOf = (ref: string | null) =>
      ref ? (charges.get(ref) ?? null) : null;
    return {
      byLine: new Map([...byLine].map(([line, ref]) => [line, chargeOf(ref)])),
      latest: chargeOf(latest),
    };
  }

  private static async bookingWithLines(
    bookingId: string,
    db: AppTransactionClient = prisma,
  ) {
    return db.booking.findUnique({
      where: { id: bookingId },
      include: {
        event: true,
        assetTransactions: { where: { included: true } },
        serviceTransactions: { where: { included: true } },
        venueTransactions: { where: { included: true } },
      },
    });
  }

  /**
   * Who earns what by an Event booking, before investors get their share: each
   * Supplier their line, and the Event Foxer their commission.
   *
   * `sourceId` is the transaction row's own id (not booking.id), because one
   * provider can supply more than one item to the same event (two Assets of the
   * same Foxer). Using booking.id alone would collide on the (sourceType,
   * sourceId, providerId) unique constraint and drop the second item's payout.
   */
  private static async duesOf(
    booking: NonNullable<Awaited<ReturnType<typeof this.bookingWithLines>>>,
    db: AppTransactionClient = prisma,
  ): Promise<EventDue[]> {
    // A Supplier who declined (`rejected`) or was replaced (`cancelled`) did
    // not do the work and the client isn't paying for that line: no payout,
    // and no investor share on it, as for the Event Foxer's commission
    // (api#660, audit INT-01). The replacement has its own line.
    const earning = <T extends { status: TransactionStatus }>(lines: T[]) =>
      lines.filter((tx) => !UNPAID_LINE_STATUSES.has(tx.status));
    const line = (
      sourceType: PayoutSourceType,
      tx: { id: string; providerId: string; agreedPrice: Prisma.Decimal },
    ) => ({
      providerId: tx.providerId,
      sourceType,
      sourceId: tx.id,
      amount: tx.agreedPrice,
    });
    // A direct venue booking (the only case Event.voucherId is ever set —
    // see its schema comment) has exactly one venueTransaction, and only added
    // items besides it, which no voucher covers: the whole discount belongs
    // to that one row. `agreedPrice` was already stored net of
    // the discount (BookingSvc.createBooking); add it back here only when
    // the voucher was platform-funded, restoring the venue owner's full cut
    // the same way `itemDue` does.
    const addBack =
      this.isDirectVenueBooking(booking) &&
      !(await this.isProviderFundedDiscount(booking.event.voucherId))
        ? booking.event.discountAmount
        : new Prisma.Decimal(0);
    const chargedLines = await this.chargedLinesForBooking(booking, db);
    return [
      ...earning(booking.assetTransactions).map((tx) =>
        line(PayoutSourceType.event_asset_transaction, tx),
      ),
      ...earning(booking.serviceTransactions).map((tx) =>
        line(PayoutSourceType.event_service_transaction, tx),
      ),
      ...earning(booking.venueTransactions).map((tx) => ({
        ...line(PayoutSourceType.event_venue_transaction, tx),
        amount: tx.agreedPrice.add(addBack),
        sharedBy: { targetVenueId: tx.venueId },
      })),
      // One per booking: there is only ever one Host per Event.
      {
        providerId: booking.event.organizerId,
        sourceType: PayoutSourceType.event_host_markup,
        sourceId: booking.id,
        amount: this.eventFoxerCommission(booking, chargedLines),
        sharedBy: { targetEventId: booking.eventId },
      },
    ];
  }

  /**
   * A venue booked on its own. Gear and services may have been added to it
   * since: then it is told from a package or a quotation by having no template
   * and being organised by the venue's own owner (BookingSvc.createBooking).
   */
  private static isDirectVenueBooking(booking: {
    event: { templateId: string | null; organizerId: string };
    assetTransactions: unknown[];
    serviceTransactions: unknown[];
    venueTransactions: { providerId: string }[];
  }): boolean {
    const [venue, ...others] = booking.venueTransactions;
    if (!venue || others.length > 0) return false;
    return (
      booking.assetTransactions.length + booking.serviceTransactions.length ===
        0 ||
      (booking.event.templateId === null &&
        booking.event.organizerId === venue.providerId)
    );
  }

  /** `duesOf` several bookings, and what each line was charged at. */
  static async duesForBookings(
    bookingIds: string[],
    db: AppTransactionClient = prisma,
  ): Promise<{
    dues: EventDue[];
    charged: Map<string, EventChargeLine>;
  }> {
    const dues: EventDue[] = [];
    const charged = new Map<string, EventChargeLine>();
    for (const id of bookingIds) {
      const booking = await this.bookingWithLines(id, db);
      if (!booking) continue;
      dues.push(...(await this.duesOf(booking, db)));
      for (const [k, v] of await this.chargedLinesForBooking(booking, db)) {
        charged.set(k, v);
      }
    }
    return { dues, charged };
  }

  /** Who an event booking would pay, investors included. Changes nothing. */
  static async previewEventBooking(bookingId: string) {
    const booking = await this.bookingWithLines(bookingId);
    if (!booking) return [];
    const paidAt = await this.eventBookingPaidAt(booking);
    const orders: PayoutOrder[] = [];
    for (const { sharedBy, amount, ...of } of await this.duesOf(booking)) {
      const kept = sharedBy
        ? await this.splitForInvestors(
            amount.toNumber(),
            sharedBy,
            of.sourceId,
            orders,
            null,
            paidAt,
          )
        : amount.toNumber();
      orders.push({ ...of, amount: kept });
    }
    return orders.filter((o) => this.isPayable(o.amount));
  }

  static async createPayoutsForEventBooking(bookingId: string) {
    const booking = await this.bookingWithLines(bookingId);
    if (!booking) return;

    const orders: PayoutOrder[] = [];
    const payments = await this.eventPaymentReferences(booking);
    const paidAt = await this.eventBookingPaidAt(booking);
    const venueFromBalance =
      this.isDirectVenueBooking(booking) &&
      (await this.hasPaidChange({ bookingId: booking.id }));
    for (const { sharedBy, amount, ...of } of await this.duesOf(booking)) {
      const paymentReference =
        of.sourceType === PayoutSourceType.event_host_markup
          ? payments.latest
          : of.sourceType === PayoutSourceType.event_venue_transaction &&
              venueFromBalance
            ? null
            : (payments.byLine.get(of.sourceId) ?? payments.latest);
      orders.push({
        ...of,
        amount: sharedBy
          ? await this.splitForInvestors(
              amount.toNumber(),
              sharedBy,
              of.sourceId,
              orders,
              paymentReference,
              paidAt,
            )
          : amount.toNumber(),
        paymentReference,
      });
    }

    const results = await Promise.allSettled([
      this.payTogether(orders, { kind: "event", id: bookingId }),
    ]);
    await this.recorded("event", bookingId, results);
  }

  /** Sends payouts that waited for a refund to be assigned (api#938). */
  static async sendWaiting(sourceIds: string[]): Promise<void> {
    const waiting = await prisma.payout.findMany({
      where: { sourceId: { in: sourceIds }, status: PayoutStatus.pending },
      select: { id: true },
    });
    for (const { id } of waiting) await this.fireTransfer(id);
  }

  /**
   * Reversals of a payout's transfer made in Stripe's dashboard (api#938):
   * counted once each as given back, so a later refund never takes back more
   * than the recipient still has.
   */
  static async recordOutsideReversals(transferId: string): Promise<void> {
    const payout = await prisma.payout.findFirst({
      where: { providerReference: transferId, status: PayoutStatus.paid },
    });
    if (!payout) return;
    const outside: Stripe.TransferReversal[] = [];
    for await (const r of stripe.transfers.listReversals(transferId, {
      limit: 100,
    })) {
      if (!r.metadata?.deductionId) outside.push(r);
    }
    for (const r of outside) {
      await PayoutDeductionRepo.reversedOutside(
        payout.id,
        r.id,
        await PayoutDeductionRepo.amountOfUnits(payout, r.amount),
      );
    }
  }

  /** A booking whose payouts are recorded, or that has none, isn't due (api#954). */
  private static async recorded(
    kind: BookingKind,
    id: string,
    results: PromiseSettledResult<void>[],
  ): Promise<void> {
    this.logFailures(results, kind, id);
    if (results.some((r) => r.status === "rejected")) return;
    await this.dueTable(kind).updateMany({
      where: { id },
      data: { payoutsDueAt: null },
    });
  }

  private static dueTable(kind: BookingKind) {
    // The three share what is used of them.
    return (
      kind === "event"
        ? prisma.booking
        : kind === "asset"
          ? prisma.assetBooking
          : prisma.serviceBooking
    ) as typeof prisma.booking;
  }

  /**
   * The sweep's: completed bookings whose payouts were never recorded, because
   * the process stopped or the database failed right after (api#954). Paying
   * one again changes nothing, as each payout is recorded once.
   */
  static async payMissing(take: number): Promise<void> {
    const kinds: [BookingKind, (id: string) => Promise<void>][] = [
      ["event", (id) => this.createPayoutsForEventBooking(id)],
      ["asset", (id) => this.createPayoutsForAssetBooking(id)],
      ["service", (id) => this.createPayoutsForServiceBooking(id)],
    ];
    for (const [kind, pay] of kinds) {
      const due = await this.dueTable(kind).findMany({
        where: {
          payoutsDueAt: { lte: new Date(Date.now() - PAYOUTS_LATE_MS) },
          status: "completed",
          ...(kind === "event" && {
            event: { eventStatus: { not: "cancelled" } },
          }),
        },
        orderBy: { payoutsDueAt: "asc" },
        take,
        select: { id: true },
      });
      for (const { id } of due) {
        // One that fails again goes to the back, so it doesn't hold up others.
        await this.dueTable(kind).updateMany({
          where: { id, payoutsDueAt: { not: null } },
          data: { payoutsDueAt: new Date() },
        });
        await pay(id).catch((e) =>
          console.error(`Payouts of ${kind} booking ${id} not recorded`, e),
        );
      }
    }
  }

  private static logFailures(
    results: PromiseSettledResult<void>[],
    sourceType: string,
    sourceId: string,
  ) {
    for (const r of results) {
      if (r.status === "rejected") {
        console.error(
          `Payout job failed for ${sourceType} ${sourceId}`,
          r.reason,
        );
      }
    }
  }
}
