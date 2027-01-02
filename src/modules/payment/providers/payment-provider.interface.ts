import type Stripe from "stripe";

export interface CheckoutSessionData {
  providerSessionId: string;
  url: string;
  allowedMethods?: string[];
}

export interface PaymentStatusData {
  status: "pending" | "processing" | "paid" | "failed" | "cancelled";
  providerReference?: string;
  paymentMethod?: string;
}

export interface RefundData {
  providerReference: string;
  status: "pending" | "succeeded" | "failed";
}

export interface PaymentProvider {
  /**
   * Creates a checkout session that the user can use to pay with multiple payment choices.
   */
  createCheckout(
    invoiceId: string,
    amount: number,
    currency: string,
    successUrl: string,
    cancelUrl: string,
    idempotencyKey?: string,
    allowedMethods?: string[],
    /** The payer's Stripe customer, for their saved cards (api#879). */
    customer?: string | null,
  ): Promise<CheckoutSessionData>;

  /**
   * Retrieves the current payment status for a given checkout session.
   */
  getPaymentStatus(providerSessionId: string): Promise<PaymentStatusData>;

  /**
   * Refunds a payment.
   */
  refund(
    providerReference: string,
    amount?: number,
    idempotencyKey?: string,
  ): Promise<RefundData>;

  /**
   * Verifies the signature of an incoming webhook payload.
   * Throws an error if invalid.
   */
  verifyWebhook(payload: string | Buffer, signature: string): Stripe.Event;
}
