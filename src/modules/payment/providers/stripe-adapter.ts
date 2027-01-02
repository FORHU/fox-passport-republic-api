import Stripe from "stripe";
import { STRIPE_SECRET_KEY } from "../../../config";
import { toStripeCents } from "../../../utils/pricing";
import { toStripeAmount } from "../../../utils/currency";
import { constructStripeEvent } from "../../../utils/stripe-webhook";
import {
  CheckoutSessionData,
  PaymentProvider,
  PaymentStatusData,
  RefundData,
} from "./payment-provider.interface";

const stripe = new Stripe(STRIPE_SECRET_KEY || "", {
  apiVersion: "2025-08-27.basil",
});

/**
 * A Checkout Session for the payer's Stripe customer (api#879): Stripe's page
 * then lists their saved cards and offers its own box to save a new one.
 */
function savedCardOptions(
  customer?: string | null,
): Partial<Stripe.Checkout.SessionCreateParams> {
  if (!customer) return {};
  return {
    customer,
    saved_payment_method_options: { payment_method_save: "enabled" },
  };
}

export class StripeAdapter implements PaymentProvider {
  async createCheckout(
    invoiceId: string,
    amount: number,
    currency: string,
    successUrl: string,
    cancelUrl: string,
    idempotencyKey?: string,
    allowedMethods?: string[],
    customer?: string | null,
  ): Promise<CheckoutSessionData> {
    const sessionPayload: Stripe.Checkout.SessionCreateParams = {
      line_items: [
        {
          price_data: {
            currency: currency.toLowerCase(),
            product_data: {
              name: `Invoice ${invoiceId}`,
            },
            // In the smallest unit of the currency: cents, or whole yen.
            // For an Event this is the invoice's grossAmount: the breakdown
            // total the client was shown (#264 T12.3).
            unit_amount: toStripeAmount(amount, currency),
          },
          quantity: 1,
        },
      ],
      mode: "payment",
      success_url: successUrl,
      cancel_url: cancelUrl,
      client_reference_id: invoiceId,
      ...savedCardOptions(customer),
    };

    // If explicit payment methods are specified, pass them;
    // otherwise omitting payment_method_types lets Stripe Checkout dynamically
    // present all multi-choice payment methods configured in the dashboard (Cards, GCash, Maya, GrabPay, etc.)
    if (allowedMethods && allowedMethods.length > 0) {
      sessionPayload.payment_method_types =
        allowedMethods as Stripe.Checkout.SessionCreateParams.PaymentMethodType[];
    }

    const session = await stripe.checkout.sessions.create(
      sessionPayload,
      idempotencyKey ? { idempotencyKey } : undefined,
    );

    if (!session.url) {
      throw new Error("Failed to create Stripe checkout session URL");
    }

    return {
      providerSessionId: session.id,
      url: session.url,
      allowedMethods: allowedMethods || ["automatic_multi_choice"],
    };
  }

  /**
   * A Checkout Session for Tokens or a voice package (api#659). It pays no
   * invoice: the webhook finds the purchase by its metadata.
   */
  async createWalletCheckout(purchase: {
    id: string;
    name: string;
    pricePhp: number;
    successUrl: string;
    cancelUrl: string;
    customer?: string | null;
  }): Promise<{ providerSessionId: string; url: string }> {
    const session = await stripe.checkout.sessions.create(
      {
        mode: "payment",
        line_items: [
          {
            price_data: {
              currency: "php",
              product_data: { name: purchase.name },
              unit_amount: toStripeCents(purchase.pricePhp),
            },
            quantity: 1,
          },
        ],
        success_url: purchase.successUrl,
        cancel_url: purchase.cancelUrl,
        client_reference_id: purchase.id,
        metadata: { walletPurchaseId: purchase.id },
        ...savedCardOptions(purchase.customer),
      },
      { idempotencyKey: `wallet:${purchase.id}` },
    );
    if (!session.url) {
      throw new Error("Failed to create Stripe checkout session URL");
    }
    return { providerSessionId: session.id, url: session.url };
  }

  /**
   * A PaymentIntent for the phone's payment sheet (test-mode build only, see
   * `VOICE_IN_APP_CARD_ENABLED`). Like the Checkout Session it pays no
   * invoice: the webhook finds the purchase by its metadata.
   */
  async createWalletIntent(purchase: {
    id: string;
    name: string;
    pricePhp: number;
    customer?: string | null;
  }): Promise<{ paymentIntentId: string; clientSecret: string }> {
    const intent = await stripe.paymentIntents.create(
      {
        amount: toStripeCents(purchase.pricePhp),
        currency: "php",
        automatic_payment_methods: { enabled: true },
        description: purchase.name,
        metadata: { walletPurchaseId: purchase.id },
        // The buyer's Stripe customer: the app can save the card or pay
        // with a saved one (api#879).
        ...(purchase.customer ? { customer: purchase.customer } : {}),
      },
      { idempotencyKey: `wallet-intent:${purchase.id}` },
    );
    if (!intent.client_secret) {
      throw new Error("Stripe returned no client secret");
    }
    return { paymentIntentId: intent.id, clientSecret: intent.client_secret };
  }

  /** The secret of an intent made earlier, for a retried request. */
  async walletIntentSecret(paymentIntentId: string): Promise<string> {
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (!intent.client_secret) {
      throw new Error("Stripe returned no client secret");
    }
    return intent.client_secret;
  }

  async getPaymentStatus(
    providerSessionId: string,
  ): Promise<PaymentStatusData> {
    const session = await stripe.checkout.sessions.retrieve(providerSessionId, {
      expand: ["payment_intent"],
    });

    let status: PaymentStatusData["status"] = "pending";

    if (session.payment_status === "paid") {
      status = "paid";
    } else if (session.status === "expired") {
      status = "failed";
    }

    const intent =
      typeof session.payment_intent === "object" &&
      session.payment_intent !== null
        ? (session.payment_intent as Stripe.PaymentIntent)
        : null;

    const providerReference =
      intent?.id ?? (session.payment_intent as string | undefined);
    const paymentMethod =
      intent?.payment_method_types?.[0] || session.payment_method_types?.[0];

    return {
      status,
      providerReference,
      paymentMethod,
    };
  }

  async refund(
    providerReference: string,
    amount?: number,
    idempotencyKey?: string,
  ): Promise<RefundData> {
    const refundParams: Stripe.RefundCreateParams = {
      payment_intent: providerReference,
    };

    if (amount) {
      refundParams.amount = Math.round(amount * 100);
    }

    const refund = await stripe.refunds.create(
      refundParams,
      idempotencyKey ? { idempotencyKey } : undefined,
    );

    let status: RefundData["status"] = "pending";
    if (refund.status === "succeeded") status = "succeeded";
    else if (refund.status === "failed") status = "failed";

    return {
      providerReference: refund.id,
      status,
    };
  }

  /** Platform or Connect endpoint secret, as `PaymentController.handleWebhook`. */
  verifyWebhook(payload: string | Buffer, signature: string): Stripe.Event {
    return constructStripeEvent(stripe.webhooks, payload, signature, [
      process.env.STRIPE_WEBHOOK_SECRET,
      process.env.STRIPE_CONNECT_WEBHOOK_SECRET,
    ]);
  }
}
