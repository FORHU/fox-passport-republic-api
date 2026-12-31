import type Stripe from "stripe";
import { Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { fromStripeAmount } from "../../utils/currency";
import { announceToAdmins } from "../../infrastructure/socket/invalidate";
import WalletReversalSvc from "../voice/wallet-reversal.service";
import PaymentDisputeRepo, {
  AGAINST_US,
  PAYER,
  payerOf,
} from "./payment-dispute.repository";

const idOf = (v: string | { id: string } | null | undefined) =>
  typeof v === "string" ? v : (v?.id ?? null);

/**
 * Chargebacks: a client asked their bank to take a payment back
 * (`charge.dispute.*`). Stripe pulls the disputed amount (plus its fee) from
 * the platform balance straight away, whoever was already paid out.
 *
 * This records each dispute so admins can see it and respond before the
 * evidence deadline. No payout is reversed automatically: whether to claw a
 * payout back is an admin's decision, made with the existing refund and
 * reversal tools (api#363).
 */
export default class PaymentDisputeSvc {
  /** Create or update the record for one Stripe dispute. Idempotent by its id. */
  static async recordFromStripe(dispute: Stripe.Dispute) {
    const paymentIntentId = idOf(dispute.payment_intent);
    const payment = paymentIntentId
      ? await prisma.payment.findUnique({
          where: { providerReference: paymentIntentId },
          select: { id: true, ...PAYER },
        })
      : null;
    const purchase =
      !payment && paymentIntentId
        ? await PaymentDisputeRepo.purchaseOf(paymentIntentId)
        : null;

    const dueBy = dispute.evidence_details?.due_by;
    const data = {
      stripeChargeId: idOf(dispute.charge) ?? "",
      paymentIntentId,
      paymentId: payment?.id ?? null,
      payerId: payment ? payerOf(payment) : (purchase?.userId ?? null),
      walletPurchaseId: purchase?.id ?? null,
      // Stripe amounts are in the currency's smallest unit; yen has no cents.
      amount: new Prisma.Decimal(
        fromStripeAmount(dispute.amount, dispute.currency),
      ),
      currency: dispute.currency,
      reason: dispute.reason,
      status: dispute.status,
      evidenceDueBy: dueBy ? new Date(dueBy * 1000) : null,
    };

    const record = await prisma.paymentDispute.upsert({
      where: { stripeDisputeId: dispute.id },
      create: { stripeDisputeId: dispute.id, ...data },
      update: data,
    });

    console.warn(
      `⚠️ Chargeback ${dispute.id} (${dispute.status}) on charge ${data.stripeChargeId}: ` +
        `${data.amount.toFixed(2)} ${dispute.currency.toUpperCase()}, reason ${dispute.reason}`,
    );
    // Tokens and voice packages have no payout to hold: what they bought goes
    // back while the bank has the money, and returns if the dispute is won.
    if (!payment && paymentIntentId) {
      await WalletReversalSvc.sync(paymentIntentId);
    }
    announceToAdmins("disputes");
    return record;
  }

  /**
   * Admin list, newest first, optionally by Stripe dispute status, or only the
   * ones to review: flagged, and assessed by nobody yet. A flag says why it is
   * worth a look; it restricts nobody by itself (owner's decision D19).
   */
  static async list(params: {
    status?: string;
    review?: boolean;
    page: number;
    limit: number;
  }) {
    const where: Prisma.PaymentDisputeWhereInput = {
      ...(params.status && { status: params.status }),
      ...(params.review && (await PaymentDisputeRepo.toReview())),
    };
    const [disputes, total] = await Promise.all([
      prisma.paymentDispute.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip: (params.page - 1) * params.limit,
        take: params.limit,
        include: {
          _count: { select: { assessments: true } },
          payment: {
            select: {
              id: true,
              invoiceId: true,
              assetBookingId: true,
              serviceBookingId: true,
              amount: true,
              status: true,
            },
          },
        },
      }),
      prisma.paymentDispute.count({ where }),
    ]);
    return {
      disputes: await this.withFlags(disputes),
      pagination: {
        page: params.page,
        limit: params.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / params.limit)),
      },
    };
  }

  /** Who paid, what a Token purchase cost FoxPassport, and why to look at it. */
  private static async withFlags<
    T extends {
      status: string;
      payerId: string | null;
      walletPurchaseId: string | null;
      _count: { assessments: number };
    },
  >(disputes: T[]) {
    const { payers, repeated, purchases, losses } =
      await PaymentDisputeRepo.context(disputes);
    return disputes.map(({ _count, ...d }) => {
      const loss = losses.get(d.walletPurchaseId ?? "");
      const counts = AGAINST_US.includes(d.status);
      const flags = [
        ...(counts && repeated.has(d.payerId ?? "") ? ["repeated"] : []),
        ...(counts && loss?.gt(0) ? ["spent_before_dispute"] : []),
      ];
      return {
        ...d,
        payer: payers.get(d.payerId ?? "") ?? null,
        purchase: purchases.get(d.walletPurchaseId ?? "") ?? null,
        loss: loss?.toFixed(2) ?? null,
        flags,
        needsReview: flags.length > 0 && _count.assessments === 0,
      };
    });
  }
}
