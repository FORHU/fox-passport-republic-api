import Stripe from "stripe";
import { STRIPE_SECRET_KEY } from "../../config";
import { AppError, notFound } from "../../utils/errors";
import { prisma } from "../../utils/prisma";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

/** A saved card as the app sees it: never more than this (api#879). */
export type SavedCard = {
  id: string;
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
};

/** What a payment needs to know of the payer's Stripe customer. */
type IntentLike = {
  id: string;
  status: string;
  customer?: string | Stripe.Customer | Stripe.DeletedCustomer | null;
  setup_future_usage?: Stripe.PaymentIntent.SetupFutureUsage | null;
};

/** States in which Stripe still lets an intent take a customer. */
const OPEN = new Set(["requires_payment_method", "requires_confirmation"]);

/**
 * Saved cards (api#879). Stripe keeps the cards under one customer per user;
 * FoxPassport keeps only that customer's id (`User.stripeCustomerId`) and
 * shows only brand, last 4 digits and expiry.
 *
 * A card is saved when the payer ticks "Save this card for next time": the app
 * confirms the payment with `setup_future_usage`, which Stripe honours only
 * for an intent that has a customer. A saved card pays the same way, by its id;
 * Stripe refuses a card that isn't the intent's customer's, so nobody can pay
 * with someone else's card.
 */
export default class SavedCardsService {
  /**
   * The user's Stripe customer, made the first time a payment needs one. Two
   * payments at the same moment get one customer: Stripe returns the same one
   * for the same key, and only the first id is ever stored.
   *
   * Null when it can't be read or made right now: the payment then goes on
   * without one, and only saving the card is lost.
   */
  static async customerFor(userId: string): Promise<string | null> {
    try {
      const stored = await prisma.user.findUnique({
        where: { id: userId },
        select: { stripeCustomerId: true },
      });
      if (!stored) return null;
      if (stored.stripeCustomerId) return stored.stripeCustomerId;
      const made = await stripe.customers.create(
        { metadata: { userId } },
        { idempotencyKey: `customer:${userId}` },
      );
      const { count } = await prisma.user.updateMany({
        where: { id: userId, stripeCustomerId: null },
        data: { stripeCustomerId: made.id },
      });
      if (count > 0) return made.id;
      // Another payment stored one first: that one is the customer.
      const now = await prisma.user.findUnique({
        where: { id: userId },
        select: { stripeCustomerId: true },
      });
      return now?.stripeCustomerId ?? null;
    } catch (e) {
      console.error(`No Stripe customer for user ${userId}:`, e);
      return null;
    }
  }

  /** The customer already stored for the user, without making one. */
  private static async storedCustomer(userId: string): Promise<string | null> {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { stripeCustomerId: true },
    });
    return user?.stripeCustomerId ?? null;
  }

  /**
   * An intent made before payers had customers, given [customer] so its card
   * can be saved, or a saved card can pay it. Left as it is when it already
   * has one, can no longer take one, or Stripe won't change it now.
   */
  static async withCustomer<T extends IntentLike>(
    intent: T,
    customer: string | null,
    saveCard = false,
  ): Promise<T> {
    if (!OPEN.has(intent.status)) {
      return intent;
    }
    const update: Stripe.PaymentIntentUpdateParams = {};
    if (!intent.customer && customer) update.customer = customer;
    if (saveCard && intent.setup_future_usage !== "on_session") {
      if (!intent.customer && !customer) return intent;
      update.setup_future_usage = "on_session";
    } else if (!saveCard && intent.setup_future_usage != null) {
      // A retry without consent must remove a previous opt-in from the open
      // PaymentIntent before it is presented again.
      update.setup_future_usage = null;
    }
    if (Object.keys(update).length === 0) return intent;
    try {
      return (await stripe.paymentIntents.update(
        intent.id,
        update,
      )) as unknown as T;
    } catch (e) {
      console.error(`Couldn't give ${intent.id} its customer:`, e);
      if (Object.prototype.hasOwnProperty.call(update, "setup_future_usage")) {
        throw new AppError(
          "The payment preference couldn't be updated. Please try again.",
          503,
          "PAYMENT_SETUP_UPDATE_FAILED",
        );
      }
      return intent;
    }
  }

  /**
   * The user's saved cards, newest first. A card saved twice is listed once.
   * None, and no customer made, for someone who never paid.
   */
  static async list(userId: string): Promise<SavedCard[]> {
    const customer = await this.storedCustomer(userId);
    if (!customer) return [];
    const methods = await stripe.customers.listPaymentMethods(customer, {
      type: "card",
      limit: 20,
    });
    const seen = new Set<string>();
    const cards: SavedCard[] = [];
    for (const m of methods.data) {
      const card = m.card;
      if (!card) continue;
      const same = card.fingerprint ?? m.id;
      if (seen.has(same)) continue;
      seen.add(same);
      cards.push({
        id: m.id,
        brand: card.brand,
        last4: card.last4,
        expMonth: card.exp_month,
        expYear: card.exp_year,
      });
    }
    return cards;
  }

  /**
   * Forgets one of the user's cards at Stripe, and any copy of it saved
   * again (listed once, so removed once). Anyone else's card, or one that
   * doesn't exist, is not found.
   */
  static async remove(userId: string, cardId: string): Promise<void> {
    const customer = await this.storedCustomer(userId);
    if (!customer) throw notFound("Card");
    let method: Stripe.PaymentMethod;
    try {
      method = await stripe.paymentMethods.retrieve(cardId);
    } catch {
      throw notFound("Card");
    }
    const owner =
      typeof method.customer === "string"
        ? method.customer
        : method.customer?.id;
    if (owner !== customer) throw notFound("Card");
    const fingerprint = method.card?.fingerprint;
    const copies = fingerprint
      ? (
          await stripe.customers.listPaymentMethods(customer, {
            type: "card",
            limit: 20,
          })
        ).data.filter(
          (m) => m.id !== cardId && m.card?.fingerprint === fingerprint,
        )
      : [];
    await stripe.paymentMethods.detach(cardId);
    for (const copy of copies) await stripe.paymentMethods.detach(copy.id);
  }
}
