import crypto from "node:crypto";
import Stripe from "stripe";
import type { PurchaseKind, WalletPurchase } from "@prisma/client";
import { STRIPE_SECRET_KEY } from "../../config";
import type { AppTransactionClient } from "../../utils/prisma";
import PaymentDisputeRepo from "../payment/payment-dispute.repository";
import NotificationService from "../notifications/user-notification.service";
import VoiceRepo from "./voice.repository";
import VoiceShopRepo from "./voice-shop.repository";
import WalletLossRepo from "./wallet-loss.repository";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

/**
 * Disputes in which the bank has the money: open ones and lost ones. An
 * inquiry (`warning_*`) takes nothing, and a won dispute gave it back.
 */
const MONEY_GONE = new Set<string>(["needs_response", "under_review", "lost"]);

/** Tokens for a top-up, messages for a voice package. */
const unitsOf = (p: WalletPurchase) =>
  p.kind === "token_pack" ? p.tokens : p.messages;

/**
 * Tokens and voice packages are not refundable, but a payment can still be
 * undone: a refund the law asks for, a card used without permission, a
 * chargeback. Then what it bought goes back too, as far as it is unspent.
 *
 * What was already spent is never taken from earned Tokens or from later
 * purchases: FoxPassport bears it (owner's decision D19). It stays on the
 * purchase as `reversedUnits - takenBackUnits`, and in money in `WalletLoss`.
 */
export default class WalletReversalSvc {
  /**
   * Brings a purchase in line with what Stripe says of its payment. It reads
   * the whole state, so events may repeat or come in any order. A purchase is
   * known by its payment once it is credited, and is checked right then too, so
   * a refund reported earlier isn't missed. False when the payment bought no
   * Tokens or voice messages.
   */
  static async sync(paymentIntentId: string): Promise<boolean> {
    const found = await VoiceShopRepo.findByIntent(paymentIntentId);
    if (!found) return false;
    const purchaseId = found.id;
    // A chargeback may be told before the purchase is known by its payment.
    await PaymentDisputeRepo.linkPurchase(paymentIntentId, found);
    const share = await this.reversedShare(paymentIntentId);
    const change = await VoiceRepo.transaction(async (tx) => {
      const before = await VoiceShopRepo.lockPurchase(tx, purchaseId);
      // Rounded up, so a part refund never leaves a Token too many.
      const reversedUnits = Math.ceil(unitsOf(before) * share);
      if (reversedUnits === 0 && before.reversedUnits === 0) {
        return { purchase: before, moved: 0 };
      }
      return this.settle(tx, { ...before, reversedUnits });
    });
    if (change.moved !== 0) this.tell(change.purchase, change.moved);
    const owing =
      change.purchase.reversedUnits - change.purchase.takenBackUnits;
    if (owing > 0 && change.purchase.status === "completed") {
      console.error(
        "[PAYMENT-ATTENTION] A Token or voice purchase was refunded or disputed after some of it was spent:",
        JSON.stringify({
          purchaseId,
          paymentIntentId,
          kind: change.purchase.kind,
          reversed: change.purchase.reversedUnits,
          alreadySpent: owing,
        }),
      );
    }
    return true;
  }

  /**
   * Takes back what is due and unspent, or returns it after a won dispute.
   * The purchase must be locked.
   */
  private static async settle(
    tx: AppTransactionClient,
    purchase: WalletPurchase,
  ) {
    const { id, userId, kind, reversedUnits } = purchase;
    const due = reversedUnits - purchase.takenBackUnits;
    let moved = 0;
    if (purchase.status === "completed" && due !== 0) {
      moved =
        due > 0
          ? -(await this.take(tx, userId, kind, due))
          : await this.giveBack(tx, userId, kind, -due);
    }
    const saved = await VoiceShopRepo.setReversal(tx, id, {
      reversedUnits,
      takenBackUnits: purchase.takenBackUnits - moved,
      reversedAt:
        moved !== 0 || !purchase.reversedAt ? new Date() : purchase.reversedAt,
    });
    await this.recordLoss(tx, saved);
    return { purchase: saved, moved };
  }

  /**
   * Tokens or messages came back unspent (a declined request). If a payment
   * that was undone still owes some, they go to that first.
   */
  static async afterReturn(
    tx: AppTransactionClient,
    userId: string,
    kind: PurchaseKind,
    returned: number,
  ) {
    let left = returned;
    if (left <= 0) return;
    for (const { id } of await VoiceShopRepo.stillOwing(tx, userId, kind)) {
      const p = await VoiceShopRepo.lockPurchase(tx, id);
      const want = Math.min(left, p.reversedUnits - p.takenBackUnits);
      if (want <= 0) continue;
      const taken = await this.take(tx, userId, kind, want);
      const saved = await VoiceShopRepo.setReversal(tx, id, {
        reversedUnits: p.reversedUnits,
        takenBackUnits: p.takenBackUnits + taken,
        reversedAt: new Date(),
      });
      await this.recordLoss(tx, saved);
      left -= taken;
      if (left <= 0) return;
    }
  }

  /**
   * Writes down how the loss on a purchase changed, if it did. The purchase must
   * be locked, so the same change is never written twice.
   */
  private static async recordLoss(
    tx: AppTransactionClient,
    purchase: WalletPurchase,
  ) {
    const total = unitsOf(purchase);
    if (purchase.status !== "completed" || !purchase.pricePhp || total <= 0) {
      return;
    }
    const units = purchase.reversedUnits - purchase.takenBackUnits;
    const amount = purchase.pricePhp.mul(units).div(total).toDecimalPlaces(2);
    const before = await WalletLossRepo.of(tx, purchase.id);
    const change = {
      units: units - before.units,
      amount: amount.sub(before.amount),
    };
    if (change.units === 0 && change.amount.isZero()) return;
    await WalletLossRepo.add(tx, {
      purchaseId: purchase.id,
      userId: purchase.userId,
      paymentIntentId: purchase.paymentIntentId,
      ...change,
    });
  }

  private static async take(
    tx: AppTransactionClient,
    userId: string,
    kind: PurchaseKind,
    units: number,
  ) {
    if (kind === "token_pack") {
      return VoiceShopRepo.takeBoughtTokens(tx, userId, units);
    }
    const taken = await VoiceRepo.takeUpTo(tx, userId, units);
    if (taken > 0) await this.recordMessages(tx, userId, -taken);
    return taken;
  }

  private static async giveBack(
    tx: AppTransactionClient,
    userId: string,
    kind: PurchaseKind,
    units: number,
  ) {
    if (kind === "token_pack") {
      await VoiceShopRepo.addBoughtTokens(tx, userId, units);
    } else {
      await VoiceRepo.give(tx, userId, units);
      await this.recordMessages(tx, userId, units);
    }
    return units;
  }

  // The locked purchase makes it happen once; the key only has to be unique.
  private static recordMessages(
    tx: AppTransactionClient,
    userId: string,
    delta: number,
  ) {
    return VoiceRepo.record(tx, {
      userId,
      delta,
      type: "reversed",
      key: `reversal:${crypto.randomUUID()}`,
    });
  }

  /** The loss ledger, for admins. */
  static losses(page: number, limit: number) {
    return WalletLossRepo.list(page, limit);
  }

  /** How much of the payment is gone, from 0 to 1. */
  private static async reversedShare(paymentIntentId: string) {
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId, {
      expand: ["latest_charge"],
    });
    const charge = intent.latest_charge as Stripe.Charge | null;
    if (!charge || !(charge.amount > 0)) return 0;
    let gone = charge.amount_refunded;
    if (charge.disputed) {
      const { data } = await stripe.disputes.list({
        payment_intent: paymentIntentId,
        limit: 100,
      });
      for (const d of data) {
        if (!MONEY_GONE.has(d.status)) continue;
        // In another currency the amounts can't be compared: all of it.
        gone += d.currency === charge.currency ? d.amount : charge.amount;
      }
    }
    return Math.min(1, gone / charge.amount);
  }

  private static tell(purchase: WalletPurchase, moved: number) {
    const count = Math.abs(moved);
    const what =
      purchase.kind === "token_pack"
        ? `${count} bought ${count === 1 ? "Token" : "Tokens"}`
        : `${count} voice ${count === 1 ? "message" : "messages"}`;
    NotificationService.create({
      userId: purchase.userId,
      type: "wallet:payment-reversed",
      title: moved < 0 ? "Purchase reversed" : "Purchase restored",
      message:
        moved < 0
          ? `Your payment was returned or disputed, so ${what} left your balance.`
          : `Your payment was confirmed again, so ${what} came back to your balance.`,
      metadata: { purchaseId: purchase.id },
    }).catch((e) =>
      console.warn("[WalletReversal] Best-effort notification failed:", e),
    );
  }
}
