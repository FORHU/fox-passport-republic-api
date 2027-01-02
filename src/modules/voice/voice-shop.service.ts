import crypto from "node:crypto";
import type Stripe from "stripe";
import type { PurchaseKind, WalletPurchase } from "@prisma/client";
import { FRONTEND_URL } from "../../config";
import { AppError, notFound } from "../../utils/errors";
import { toStripeCents } from "../../utils/pricing";
import type { AppTransactionClient } from "../../utils/prisma";
import { AuditActor, recordChange } from "../audit/audit.service";
import { StripeAdapter } from "../payment/providers/stripe-adapter";
import RewardSettingsService from "../reward-settings/reward-settings.service";
import VoiceRepo from "./voice.repository";
import VoiceShopRepo from "./voice-shop.repository";
import VoiceService from "./voice.service";
import WalletReversalSvc from "./wallet-reversal.service";
import SavedCardsSvc from "../payment/saved-cards.service";

const stripeAdapter = new StripeAdapter();

function closed() {
  return new AppError("This isn't on sale yet.", 403, "VOICE_SALES_CLOSED");
}

/** What a client sees of one purchase. */
const receipt = (p: WalletPurchase) => ({
  id: p.id,
  kind: p.kind,
  method: p.method,
  status: p.status,
  messages: p.messages,
  tokens: p.tokens,
  checkoutUrl: p.status === "pending" ? p.checkoutUrl : null,
});

/** A retry must ask for the same thing it did the first time. */
function sameRequest(
  p: WalletPurchase,
  itemId: string,
  method: "tokens" | "card",
) {
  if (p.itemId !== itemId || p.method !== method) {
    throw new AppError("That request key was used for something else.", 409);
  }
  return p;
}

/** Selling voice packages and Token top-ups (api#659). */
export default class VoiceShopService {
  /** Packages go on sale with charging; money also needs its own switch. */
  static async open() {
    const packages = await VoiceService.chargingOn();
    const money =
      packages &&
      (await RewardSettingsService.get("voice.moneySalesEnabled")) === 1;
    return { packages, money };
  }

  static async catalogue() {
    const open = await VoiceShopService.open();
    const [packages, tokenPacks] = await Promise.all([
      open.packages ? VoiceShopRepo.packages() : [],
      open.money ? VoiceShopRepo.tokenPacks() : [],
    ]);
    return {
      money: open.money,
      packages: packages.map(({ active: _, ...p }) => ({
        ...p,
        pricePhp: Number(p.pricePhp),
      })),
      tokenPacks: tokenPacks.map(({ active: _, ...p }) => ({
        ...p,
        pricePhp: Number(p.pricePhp),
      })),
    };
  }

  static async buyWithTokens(
    userId: string,
    packageId: string,
    clientKey: string,
  ) {
    if (!(await VoiceShopService.open()).packages) throw closed();
    const key = `${userId}:${clientKey}`;
    const earlier = await VoiceShopRepo.findByKey(key);
    if (earlier) return receipt(sameRequest(earlier, packageId, "tokens"));

    const item = await VoiceShopRepo.findPackage(packageId);
    if (!item?.active) throw notFound("Package");
    try {
      const purchase = await VoiceRepo.transaction(async (tx) => {
        const spent = await VoiceShopRepo.spendTokens(
          tx,
          userId,
          item.priceTokens,
        );
        if (!spent) {
          throw new AppError(
            "You don't have enough Tokens for this package.",
            402,
            "TOKENS_NOT_ENOUGH",
          );
        }
        const made = await VoiceShopRepo.create(
          {
            userId,
            kind: "voice_package",
            method: "tokens",
            status: "completed",
            completedAt: new Date(),
            itemId: item.id,
            messages: item.messages,
            boughtTokensSpent: spent.bought,
            earnedTokensSpent: spent.earned,
            key,
          },
          tx,
        );
        if (spent.earned > 0) {
          await VoiceShopRepo.recordEarnedSpend(
            tx,
            userId,
            spent.earned,
            `Bought ${item.messages} voice messages`,
          );
        }
        await VoiceShopService.credit(tx, made);
        return made;
      });
      return receipt(purchase);
    } catch (e) {
      // The same request arriving twice at once: the other one bought it.
      const saved = await VoiceShopRepo.findByKey(key);
      if (saved) return receipt(sameRequest(saved, packageId, "tokens"));
      throw e;
    }
  }

  /** Starts a Stripe Checkout; the webhook credits it once it is paid. */
  static async checkout(
    userId: string,
    kind: PurchaseKind,
    itemId: string,
    clientKey: string,
  ) {
    if (!(await VoiceShopService.open()).money) throw closed();
    const key = `${userId}:${clientKey}`;
    let purchase = await VoiceShopRepo.findByKey(key);
    if (purchase) {
      sameRequest(purchase, itemId, "card");
      if (purchase.status !== "pending" || purchase.checkoutUrl) {
        return receipt(purchase);
      }
    }

    const item =
      kind === "voice_package"
        ? await VoiceShopRepo.findPackage(itemId)
        : await VoiceShopRepo.findTokenPack(itemId);
    if (!item?.active) throw notFound("Package");
    const messages = "messages" in item ? item.messages : 0;
    const tokens = "tokens" in item ? item.tokens : 0;
    purchase ??= await VoiceShopRepo.create({
      id: crypto.randomUUID(),
      userId,
      kind,
      method: "card",
      itemId,
      messages,
      tokens,
      pricePhp: item.pricePhp,
      key,
    });

    let session;
    try {
      session = await stripeAdapter.createWalletCheckout({
        id: purchase.id,
        name: messages ? `${messages} voice messages` : `${tokens} Tokens`,
        pricePhp: Number(purchase.pricePhp),
        successUrl: `${FRONTEND_URL}/messages?purchase=${purchase.id}`,
        cancelUrl: `${FRONTEND_URL}/messages?purchase=cancelled`,
        customer: await SavedCardsSvc.customerFor(userId),
      });
    } catch (e) {
      console.error("Wallet checkout could not be started:", e);
      throw new AppError("Payment couldn't be started. Try again.", 502);
    }
    return receipt(
      await VoiceShopRepo.setSession(
        purchase.id,
        session.providerSessionId,
        session.url,
      ),
    );
  }

  /**
   * Starts a card payment for the phone's payment sheet; the webhook credits
   * it once it is paid. Off unless `VOICE_IN_APP_CARD_ENABLED=1`: it is for
   * trying the shop with Stripe test keys, and the stores want their own
   * billing for what is bought in the app.
   */
  static async payInApp(
    userId: string,
    kind: PurchaseKind,
    itemId: string,
    clientKey: string,
  ) {
    if (process.env.VOICE_IN_APP_CARD_ENABLED !== "1") {
      throw new AppError(
        "Paying by card in the app isn't turned on.",
        403,
        "IN_APP_CARD_OFF",
      );
    }
    if (!(await VoiceShopService.open()).money) throw closed();
    const key = `${userId}:${clientKey}`;
    let purchase = await VoiceShopRepo.findByKey(key);
    if (purchase) {
      sameRequest(purchase, itemId, "card");
      if (purchase.status !== "pending") return receipt(purchase);
    }

    const item =
      kind === "voice_package"
        ? await VoiceShopRepo.findPackage(itemId)
        : await VoiceShopRepo.findTokenPack(itemId);
    if (!item?.active) throw notFound("Package");
    const messages = "messages" in item ? item.messages : 0;
    const tokens = "tokens" in item ? item.tokens : 0;
    purchase ??= await VoiceShopRepo.create({
      id: crypto.randomUUID(),
      userId,
      kind,
      method: "card",
      itemId,
      messages,
      tokens,
      pricePhp: item.pricePhp,
      key,
    });

    try {
      if (purchase.paymentIntentId) {
        return {
          ...receipt(purchase),
          clientSecret: await stripeAdapter.walletIntentSecret(
            purchase.paymentIntentId,
          ),
        };
      }
      const intent = await stripeAdapter.createWalletIntent({
        id: purchase.id,
        name: messages ? `${messages} voice messages` : `${tokens} Tokens`,
        pricePhp: Number(purchase.pricePhp),
        customer: await SavedCardsSvc.customerFor(userId),
      });
      const saved = await VoiceShopRepo.setIntent(
        purchase.id,
        intent.paymentIntentId,
      );
      return { ...receipt(saved), clientSecret: intent.clientSecret };
    } catch (e) {
      console.error("In-app payment could not be started:", e);
      throw new AppError("Payment couldn't be started. Try again.", 502);
    }
  }

  /** Gives what a purchase bought. Called inside its transaction, once. */
  private static async credit(
    tx: AppTransactionClient,
    purchase: WalletPurchase,
  ) {
    if (purchase.kind === "token_pack") {
      await VoiceShopRepo.addBoughtTokens(tx, purchase.userId, purchase.tokens);
      return;
    }
    await VoiceRepo.give(tx, purchase.userId, purchase.messages);
    await VoiceRepo.record(tx, {
      userId: purchase.userId,
      delta: purchase.messages,
      type: "purchase",
      key: `purchase:${purchase.id}`,
    });
  }

  /** Stripe says a session was completed. Credits a paid purchase once. */
  static async complete(session: Stripe.Checkout.Session) {
    // A delayed method completes unpaid and reports success later.
    if (session.payment_status !== "paid") return;
    const paymentIntentId =
      typeof session.payment_intent === "string"
        ? session.payment_intent
        : (session.payment_intent?.id ?? null);
    await VoiceShopService.settle(
      session.id,
      session.metadata!.walletPurchaseId,
      session.currency,
      session.amount_total,
      paymentIntentId,
    );
  }

  /** A payment sheet payment succeeded. Credits it once. */
  static async completeIntent(intent: Stripe.PaymentIntent) {
    await VoiceShopService.settle(
      intent.id,
      intent.metadata.walletPurchaseId,
      intent.currency,
      intent.amount_received,
      intent.id,
    );
  }

  /** The payer gave up on the sheet; nothing was charged. */
  static async cancelIntent(intent: Stripe.PaymentIntent) {
    await VoiceRepo.transaction((tx) =>
      VoiceShopRepo.move(tx, intent.metadata.walletPurchaseId, ["pending"], {
        status: "expired",
      }),
    );
  }

  /** Credits a paid purchase, once, if what was paid is what it cost. */
  private static async settle(
    paidRef: string,
    purchaseId: string,
    currency: string | null,
    amount: number | null,
    paymentIntentId: string | null,
  ) {
    const purchase = await VoiceShopRepo.findPurchase(purchaseId);
    if (!purchase) {
      console.error(
        `[PAYMENT-ATTENTION] Payment ${paidRef} has no wallet purchase`,
      );
      if (!paymentIntentId) {
        throw new Error(
          `Payment ${paidRef} has no purchase or refundable intent`,
        );
      }
      const refund = await stripeAdapter.refund(
        paymentIntentId,
        undefined,
        `wallet-orphan:${paymentIntentId}`,
      );
      if (refund.status === "failed") {
        throw new Error(`Could not refund orphan wallet payment ${paidRef}`);
      }
      console.error(
        `[PAYMENT-ATTENTION] Refund ${refund.providerReference} for orphan wallet payment ${paidRef} is ${refund.status}`,
      );
      return;
    }
    if (
      currency !== "php" ||
      amount !== toStripeCents(Number(purchase.pricePhp))
    ) {
      console.error(
        `Payment ${paidRef} does not match purchase ${purchase.id}; not credited`,
      );
      return;
    }
    await VoiceRepo.transaction(async (tx) => {
      // The status is the guard: whatever Stripe sends again, one credit.
      const first = await VoiceShopRepo.move(
        tx,
        purchase.id,
        ["pending", "expired"],
        { status: "completed", completedAt: new Date(), paymentIntentId },
      );
      if (first) await VoiceShopService.credit(tx, purchase);
    });
    // Refunded or disputed before it could be credited. If Stripe can't be
    // asked now, the event is sent again and only this part runs.
    if (paymentIntentId) await WalletReversalSvc.sync(paymentIntentId);
  }

  /** The payer never finished; nothing was charged. */
  static async expire(session: Stripe.Checkout.Session) {
    await VoiceRepo.transaction((tx) =>
      VoiceShopRepo.move(tx, session.metadata!.walletPurchaseId, ["pending"], {
        status: "expired",
      }),
    );
  }

  static async history(userId: string) {
    return (await VoiceShopRepo.history(userId)).map((p) => ({
      ...p,
      pricePhp: p.pricePhp === null ? null : Number(p.pricePhp),
    }));
  }

  /** Every package and top-up, for the admin who prices them. */
  static async adminCatalogue() {
    const [packages, tokenPacks] = await Promise.all([
      VoiceShopRepo.packages(false),
      VoiceShopRepo.tokenPacks(false),
    ]);
    return { packages, tokenPacks };
  }

  static async updatePackage(
    id: string,
    data: { pricePhp?: number; priceTokens?: number; active?: boolean },
    actor?: AuditActor,
  ) {
    const previous = await VoiceShopRepo.findPackage(id);
    if (!previous) throw notFound("Package");
    const current = await VoiceShopRepo.updatePackage(id, data);
    await recordChange(actor, "voicePackage.change", id, { previous, current });
    return current;
  }

  static async updateTokenPack(
    id: string,
    data: { pricePhp?: number; active?: boolean },
    actor?: AuditActor,
  ) {
    const previous = await VoiceShopRepo.findTokenPack(id);
    if (!previous) throw notFound("Package");
    const current = await VoiceShopRepo.updateTokenPack(id, data);
    await recordChange(actor, "tokenPack.change", id, { previous, current });
    return current;
  }
}
