import { sendServerError, sendClientError } from "../../utils/errors";
import { Request, Response } from "express";
import Joi from "joi";
import { PaymentStatus, Prisma } from "@prisma/client";
import PaymentSvc from "./payment.service";
import SavedCardsSvc from "./saved-cards.service";
import WebhookSvc from "./webhook.service";
import VoiceShopService from "../voice/voice-shop.service";
import Stripe from "stripe";
import { constructStripeEvent } from "../../utils/stripe-webhook";

/**
 * The statuses a hand-written payment record may carry, read from the enum.
 * The list used to be typed out and included `"completed"`, which isn't a
 * `PaymentStatus`, and left out `paid`, so marking a payment paid by hand
 * failed with a 500.
 */
const PAYMENT_STATUSES = Object.values(PaymentStatus);

/** The Checkout Session of a Token or voice package purchase, if it is one. */
function walletCheckout(event: Stripe.Event) {
  if (
    event.type !== "checkout.session.completed" &&
    event.type !== "checkout.session.async_payment_succeeded" &&
    event.type !== "checkout.session.expired"
  ) {
    return null;
  }
  const session = event.data.object as Stripe.Checkout.Session;
  return session.metadata?.walletPurchaseId ? session : null;
}

/** The PaymentIntent of a payment-sheet purchase, if it is one. */
function walletIntent(event: Stripe.Event) {
  if (
    event.type !== "payment_intent.succeeded" &&
    event.type !== "payment_intent.canceled"
  ) {
    return null;
  }
  const intent = event.data.object as Stripe.PaymentIntent;
  return intent.metadata?.walletPurchaseId ? intent : null;
}

export default class PaymentController {
  // GET ALL PAYMENTS
  static async getAllPayments(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        bookingId: Joi.string().uuid().optional(),
        paymentStatus: Joi.string().optional(),
      });

      const { error, value } = schema.validate(req.query);
      if (error) {
        return sendClientError(res, error, 400);
      }

      const payments = await PaymentSvc.getAllPayments(value);
      return res.status(200).json({
        success: true,
        count: payments.length,
        data: payments,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET PAYMENT BY ID
  static async getPaymentById(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        id: Joi.string().uuid().required(),
      });

      const { error, value } = schema.validate(req.params);
      if (error) {
        return sendClientError(res, error, 400);
      }

      const payment = await PaymentSvc.getPaymentById(value.id);
      return res.status(200).json({
        success: true,
        data: payment,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET PAYMENT BY TRANSACTION ID
  static async getPaymentByTransactionId(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        transactionId: Joi.string().required(),
      });

      const { error, value } = schema.validate(req.params);
      if (error) {
        return sendClientError(res, error, 400);
      }

      const payment = await PaymentSvc.getPaymentByTransactionIdForViewer(
        value.transactionId,
        req.user!,
      );
      return res.status(200).json({
        success: true,
        data: payment,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // CREATE PAYMENT (manual record)
  static async createPayment(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        bookingId: Joi.string().uuid().required(),
        amount: Joi.number().min(0).required(),
        currency: Joi.string().length(3).uppercase().optional(),
        paymentMethod: Joi.string().required(),
        paymentType: Joi.string().valid("deposit", "full").required(),
        paymentStatus: Joi.string()
          .valid(...PAYMENT_STATUSES)
          .optional(),
        gatewayResponse: Joi.string().optional(),
      });

      const { error, value } = schema.validate(req.body);
      if (error) {
        return sendClientError(res, error, 400);
      }

      const { paymentMethod, ...rest } = value;
      const payment = await PaymentSvc.createPayment({
        ...rest,
        method: paymentMethod,
      });
      return res.status(201).json({
        success: true,
        message: "Payment created successfully",
        data: payment,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // UPDATE PAYMENT
  static async updatePayment(req: Request, res: Response) {
    try {
      const paramsSchema = Joi.object({
        id: Joi.string().uuid().required(),
      });

      const { error: paramsError, value: params } = paramsSchema.validate(
        req.params,
      );
      if (paramsError) {
        return res.status(400).json({ message: paramsError.message });
      }

      const bodySchema = Joi.object({
        paymentStatus: Joi.string()
          .valid(...PAYMENT_STATUSES)
          .optional(),
        gatewayResponse: Joi.string().optional(),
      });

      const { error: bodyError, value: body } = bodySchema.validate(req.body);
      if (bodyError) {
        return res.status(400).json({ message: bodyError.message });
      }

      const payment = await PaymentSvc.updatePayment(params.id, body);
      return res.status(200).json({
        success: true,
        message: "Payment updated successfully",
        data: payment,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET BOOKING PAYMENTS
  static async getBookingPayments(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        bookingId: Joi.string().uuid().required(),
      });

      const { error, value } = schema.validate(req.params);
      if (error) {
        return sendClientError(res, error, 400);
      }

      await PaymentSvc.assertCanViewBookingPayments(value.bookingId, req.user!);
      const payments = await PaymentSvc.getBookingPayments(value.bookingId);
      return res.status(200).json({
        success: true,
        count: payments.length,
        data: payments,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // GET REMAINING BALANCE
  /** The caller's saved cards: brand, last 4 digits and expiry (api#879). */
  static async listCards(req: Request, res: Response) {
    try {
      const cards = await SavedCardsSvc.list(req.user!.userId);
      return res.status(200).json({ success: true, data: cards });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  /** Removes one of the caller's saved cards; anyone else's is not found. */
  static async removeCard(req: Request, res: Response) {
    try {
      const { error, value } = Joi.object({
        id: Joi.string()
          .pattern(/^pm_[A-Za-z0-9_]+$/)
          .max(255)
          .required(),
      }).validate(req.params);
      if (error) return sendClientError(res, error, 400);
      await SavedCardsSvc.remove(req.user!.userId, value.id);
      return res.status(200).json({ success: true });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  static async getRemainingBalance(req: Request, res: Response) {
    try {
      const schema = Joi.object({
        bookingId: Joi.string().uuid().required(),
      });

      const { error, value } = schema.validate(req.params);
      if (error) {
        return sendClientError(res, error, 400);
      }

      const balance = await PaymentSvc.getRemainingBalance(
        value.bookingId,
        req.user!,
      );
      return res.status(200).json({
        success: true,
        data: balance,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // CREATE STRIPE PAYMENT INTENT
  static async createPaymentIntent(req: Request, res: Response) {
    try {
      // `amount` and `currency` are checked against what the server works
      // out, never used (api#559); older apps still send them.
      const schema = Joi.object({
        amount: Joi.number().min(0).optional(),
        currency: Joi.string().length(3).uppercase().optional(),
        bookingId: Joi.string().uuid().required(),
        description: Joi.string().optional(),
      });

      const { error, value } = schema.validate(req.body);
      if (error) {
        return sendClientError(res, error, 400);
      }

      const intentData = await PaymentSvc.createPaymentIntent(value, req.user!);
      return res.status(200).json({
        success: true,
        data: intentData,
      });
    } catch (e: unknown) {
      return sendServerError(res, e, { success: true });
    }
  }

  // HANDLE STRIPE WEBHOOK
  static async handleWebhook(req: Request, res: Response) {
    const sig = req.headers["stripe-signature"];
    // Read per request, not from config at import: tests set them at runtime.
    // The platform endpoint's secret, then the Connect endpoint's (events on
    // Foxers' connected accounts, such as account.updated). Either may sign.
    const webhookSecrets = [
      process.env.STRIPE_WEBHOOK_SECRET,
      process.env.STRIPE_CONNECT_WEBHOOK_SECRET,
    ];

    if (!sig || !webhookSecrets.some((s) => s?.trim())) {
      console.warn(
        "⚠️ Webhook Warning: Missing stripe-signature or webhook secret",
      );
      return res.status(400).send("Webhook Error: Missing signature or secret");
    }

    let event: Stripe.Event;

    try {
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || "", {
        apiVersion: "2025-08-27.basil",
      });
      event = constructStripeEvent(
        stripe.webhooks,
        req.body,
        sig,
        webhookSecrets,
      );
    } catch (e: unknown) {
      const err = e as Error;
      console.error(`❌ Webhook signature verification failed: ${err.message}`);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // Everything the event means is the service's business - see
    // `docs/REDIS-PLAN.md` §0b. What stays here is the part that is genuinely
    // HTTP: the raw body, the signature header, and the 400s above — plus
    // this one dispatch, because `PaymentSvc.handleStripeEvent`'s own switch
    // has no case for the new Checkout Session flow's event types (they fell
    // into its `default: console.log("Unhandled event type")` branch, which
    // is silent data loss: a citizen could pay and the payment would never
    // be confirmed). `payment_intent.succeeded` and everything else keeps
    // going through the legacy handler, untouched.
    // Tokens and voice packages pay no invoice, so they are settled apart
    // (api#659). Delayed methods report success in a second event.
    const wallet = walletCheckout(event);
    const walletPaid = walletIntent(event);
    if (walletPaid) {
      await WebhookSvc.processEventWithIdempotency(
        "stripe",
        event.id,
        event.type,
        event.data.object as unknown as Prisma.InputJsonValue,
        () =>
          event.type === "payment_intent.canceled"
            ? VoiceShopService.cancelIntent(walletPaid)
            : VoiceShopService.completeIntent(walletPaid),
      );
    } else if (wallet) {
      await WebhookSvc.processEventWithIdempotency(
        "stripe",
        event.id,
        event.type,
        event.data.object as unknown as Prisma.InputJsonValue,
        () =>
          event.type === "checkout.session.expired"
            ? VoiceShopService.expire(wallet)
            : VoiceShopService.complete(wallet),
      );
    } else if (event.type === "checkout.session.completed") {
      const session = event.data.object as Stripe.Checkout.Session;
      await WebhookSvc.processEventWithIdempotency(
        "stripe",
        event.id,
        event.type,
        event.data.object as unknown as Prisma.InputJsonValue,
        async () => {
          const providerReference =
            typeof session.payment_intent === "string"
              ? session.payment_intent
              : (session.payment_intent?.id ?? session.id);
          const paymentMethod = session.payment_method_types?.[0] || "card";
          await WebhookSvc.handlePaymentSuccess(
            session.id,
            providerReference,
            // Stripe reports amount_total in the smallest currency unit;
            // the invoice/checkout amounts here are whole-currency, matching
            // how `StripeAdapter.createCheckout` sent it (`amount * 100`).
            (session.amount_total ?? 0) / 100,
            session.currency ?? "php",
            paymentMethod,
          );
        },
      );
    } else if (event.type === "checkout.session.expired") {
      const session = event.data.object as Stripe.Checkout.Session;
      await WebhookSvc.processEventWithIdempotency(
        "stripe",
        event.id,
        event.type,
        event.data.object as unknown as Prisma.InputJsonValue,
        async () => {
          await WebhookSvc.handleCheckoutExpired(session.id);
        },
      );
    } else if (
      event.type === "payment_intent.succeeded" ||
      // A declined booking payment, and refunds: a redelivery must not
      // re-send the refund email or notification (api#362).
      event.type === "payment_intent.payment_failed" ||
      event.type === "charge.refunded" ||
      event.type === "refund.updated" ||
      // A transfer taken back in Stripe's dashboard (api#938).
      event.type === "transfer.reversed" ||
      // A Foxer's Connect account changed (onboarding finished): it can
      // retry their payouts, so it must run once per event.
      event.type === "account.updated" ||
      // Chargebacks, recorded for admins (api#363).
      event.type === "charge.dispute.created" ||
      event.type === "charge.dispute.updated" ||
      event.type === "charge.dispute.closed"
    ) {
      // Wrapped like the events above so a redelivery is skipped once
      // handled, and a failure that leaves it unprocessed is answered 5xx
      // (the route's asyncHandler) so Stripe retries.
      await WebhookSvc.processEventWithIdempotency(
        "stripe",
        event.id,
        event.type,
        event.data.object as unknown as Prisma.InputJsonValue,
        () => PaymentSvc.handleStripeEvent(event),
      );
    } else {
      await PaymentSvc.handleStripeEvent(event);
    }

    res.json({ received: true });
  }
}
