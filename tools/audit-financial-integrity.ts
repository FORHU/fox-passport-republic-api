/**
 * Read-only report of historical refund, payment and payout discrepancies.
 *
 * Every database query runs in a repeatable-read transaction which PostgreSQL
 * marks read-only. Stripe inspection is optional and accepts test keys only.
 * Rows contain internal ids, amounts and evidence, never names or emails.
 * This command reports evidence and suggested review actions; it has no repair
 * path.
 *
 *   pnpm exec tsx tools/audit-financial-integrity.ts \
 *     --expect-host=127.0.0.1 --expect-db=foxpassportrepublic_copy
 *   pnpm exec tsx tools/audit-financial-integrity.ts \
 *     --expect-host=127.0.0.1 --expect-db=foxpassportrepublic_copy --stripe --json
 */

import Stripe from "stripe";
import { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { fromStripeAmount } from "../src/utils/currency";
import {
  auditBookingChanges,
  auditScope,
  type AuditCheck,
} from "./audit-booking-changes";

export interface FinancialAuditRow {
  kind: string;
  bookingId: string;
  refId: string | null;
  amount: Prisma.Decimal | null;
  detail: string;
  suggestedAction: string;
}

export interface FinancialAuditCheck {
  code: string;
  title: string;
  certainty: "certain" | "check";
  rows: FinancialAuditRow[];
}

interface CheckQuery extends Omit<FinancialAuditCheck, "rows"> {
  sql: Prisma.Sql;
}

const CHECKS: CheckQuery[] = [
  {
    code: "DUPLICATE_TRANSFER_REFERENCE",
    title: "More than one payout record claims the same Stripe transfer",
    certainty: "certain",
    sql: Prisma.sql`
      SELECT 'payout' AS kind, MIN(id) AS "bookingId",
             MAX(id) AS "refId", SUM("payoutAmount") AS amount,
             'transfer ' || "providerReference" || ' is recorded on ' || COUNT(*) || ' payouts' AS detail,
             'Compare the payout records with the Stripe transfer and retain the verified links.' AS "suggestedAction"
        FROM payouts
       WHERE "providerReference" IS NOT NULL
       GROUP BY "providerReference"
      HAVING COUNT(*) > 1
      UNION ALL
      SELECT 'payout_send', MIN("payoutId"), MAX(id), SUM(amount),
             'transfer ' || "transferId" || ' is recorded on ' || COUNT(*) || ' send attempts',
             'Compare the send attempts with Stripe and preserve the original transfer evidence.'
        FROM payout_sends
       WHERE "transferId" IS NOT NULL
       GROUP BY "transferId"
      HAVING COUNT(*) > 1`,
  },
  {
    code: "PAID_PAYOUT_WITHOUT_TRANSFER",
    title: "A paid payout has no recorded Stripe transfer id",
    certainty: "check",
    sql: Prisma.sql`
      SELECT 'payout' AS kind, p.id AS "bookingId", p.id AS "refId",
             p."payoutAmount" AS amount,
             'paid payout has no providerReference and no sent payout send' AS detail,
             'Read the Stripe transfer history before changing payout status or sending again.' AS "suggestedAction"
        FROM payouts p
       WHERE p.status::text = 'paid'
         AND p."providerReference" IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM payout_sends s
            WHERE s."payoutId" = p.id AND s.outcome::text = 'sent'
              AND s."transferId" IS NOT NULL
         )`,
  },
  {
    code: "REFUND_WITHOUT_STRIPE_REFERENCE",
    title: "A successful refund has no recorded Stripe refund id",
    certainty: "check",
    sql: Prisma.sql`
      SELECT 'refund' AS kind, COALESCE(r."bookingId", r."assetBookingId",
             r."serviceBookingId", r."paymentId", r.id) AS "bookingId",
             r.id AS "refId", r.amount,
             'successful refund has no providerReference' AS detail,
             'Check Stripe by the payment intent and amount; do not issue another refund until verified.' AS "suggestedAction"
        FROM refunds r
       WHERE r.status::text = 'succeeded' AND r.amount > 0
         AND r."providerReference" IS NULL`,
  },
  {
    code: "REJECTED_REFUND_STILL_COUNTS",
    title: "An administratively rejected refund still has a positive amount",
    certainty: "certain",
    sql: Prisma.sql`
      SELECT 'refund' AS kind, COALESCE(r."bookingId", r."assetBookingId",
             r."serviceBookingId", r."paymentId", r.id) AS "bookingId",
             r.id AS "refId", r.amount,
             'refund.dispute.reject was recorded but the refund amount remains positive' AS detail,
             'Compare the rejection audit record with Stripe and the current refund row.' AS "suggestedAction"
        FROM refunds r
        JOIN audit_logs a ON a."targetId" = r.id
       WHERE a.action = 'refund.dispute.reject' AND a.outcome = 'allowed'
         AND r.amount > 0
       GROUP BY r.id, r."bookingId", r."assetBookingId", r."serviceBookingId", r."paymentId", r.amount`,
  },
  {
    code: "FAILED_REFUND_WITH_MATCHING_SUCCESS",
    title: "A failed refund has a successful refund for the same obligation and amount",
    certainty: "check",
    sql: Prisma.sql`
      SELECT 'refund' AS kind,
             COALESCE(f."bookingId", f."assetBookingId", f."serviceBookingId", f."paymentId", f.id) AS "bookingId",
             f.id AS "refId", f.amount,
             'failed refund ' || f.id || ' matches successful refund ' || s.id AS detail,
             'Verify both Stripe objects and determine whether the failed row is still owed.' AS "suggestedAction"
        FROM refunds f
        JOIN refunds s ON s.status::text = 'succeeded' AND s.amount = f.amount
         AND s.id <> f.id
         AND (f."paymentId" IS NOT NULL AND f."paymentId" = s."paymentId"
           OR f."bookingId" IS NOT NULL AND f."bookingId" = s."bookingId"
           OR f."assetBookingId" IS NOT NULL AND f."assetBookingId" = s."assetBookingId"
           OR f."serviceBookingId" IS NOT NULL AND f."serviceBookingId" = s."serviceBookingId")
       WHERE f.status::text = 'failed'`,
  },
  {
    code: "REFUNDS_EXCEED_RECORDED_PAYMENT",
    title: "Successful refunds exceed the collected amount recorded for an obligation",
    certainty: "check",
    sql: Prisma.sql`
      WITH payment_refunds AS (
        SELECT r."paymentId", SUM(r.amount) AS refunded
          FROM refunds r
         WHERE r.status::text = 'succeeded' AND r."paymentId" IS NOT NULL
         GROUP BY r."paymentId"
      )
      SELECT 'payment' AS kind, p.id AS "bookingId", p.id AS "refId",
             (pr.refunded - p.amount) AS amount,
             'successful refunds ' || pr.refunded || ' exceed payment ' || p.amount AS detail,
             'Reconcile the payment intent and every refund in Stripe before any adjustment.' AS "suggestedAction"
        FROM payment_refunds pr JOIN payments p ON p.id = pr."paymentId"
       WHERE pr.refunded > p.amount
      UNION ALL
      SELECT 'asset_booking', b.id, b.id, (r.refunded - b."totalAmount"),
             'successful refunds ' || r.refunded || ' exceed booking total ' || b."totalAmount",
             'Compare the booking payment intent and all Stripe refunds before any adjustment.'
        FROM asset_bookings b
        JOIN (SELECT "assetBookingId", SUM(amount) AS refunded FROM refunds
               WHERE status::text = 'succeeded' AND "assetBookingId" IS NOT NULL
               GROUP BY "assetBookingId") r ON r."assetBookingId" = b.id
       WHERE r.refunded > b."totalAmount"
         AND NOT EXISTS (SELECT 1 FROM payments p WHERE p."assetBookingId" = b.id)
      UNION ALL
      SELECT 'service_booking', b.id, b.id, (r.refunded - b."totalAmount"),
             'successful refunds ' || r.refunded || ' exceed booking total ' || b."totalAmount",
             'Compare the booking payment intent and all Stripe refunds before any adjustment.'
        FROM service_bookings b
        JOIN (SELECT "serviceBookingId", SUM(amount) AS refunded FROM refunds
               WHERE status::text = 'succeeded' AND "serviceBookingId" IS NOT NULL
               GROUP BY "serviceBookingId") r ON r."serviceBookingId" = b.id
       WHERE r.refunded > b."totalAmount"
         AND NOT EXISTS (SELECT 1 FROM payments p WHERE p."serviceBookingId" = b.id)`,
  },
  {
    code: "PARTIAL_REFUND_VOIDED_PAYOUT",
    title: "A source-refunded payout has deductions below the payout amount",
    certainty: "check",
    sql: Prisma.sql`
      SELECT 'payout' AS kind, p.id AS "bookingId", p."sourceId" AS "refId",
             (p."payoutAmount" - COALESCE(d.total, 0)) AS amount,
             'source_refunded payout has only ' || COALESCE(d.total, 0) || ' recorded deductions against ' || p."payoutAmount" AS detail,
             'Verify the refund and deduction ledger; determine whether the payout was voided by a partial refund.' AS "suggestedAction"
        FROM payouts p
        LEFT JOIN (
          SELECT "sourceType", "sourceId", "providerId", SUM(amount) AS total
            FROM payout_deductions GROUP BY "sourceType", "sourceId", "providerId"
        ) d ON d."sourceType" = p."sourceType" AND d."sourceId" = p."sourceId"
           AND d."providerId" = p."providerId"
       WHERE p."failureReason"::text = 'source_refunded'
         AND COALESCE(d.total, 0) < p."payoutAmount"`,
  },
  {
    code: "ITEM_REFUND_RECOVERY_DEBT",
    title: "A paid payout has an item refund amount awaiting recovery",
    certainty: "certain",
    sql: Prisma.sql`
      SELECT 'payout' AS kind, p.id AS "bookingId", p."sourceId" AS "refId",
             p."itemRefundAmount" AS amount,
             'paid payout retains an itemRefundAmount recovery balance' AS detail,
             'Reconcile the balance with the recipient and payout evidence; do not resend the refund.' AS "suggestedAction"
        FROM payouts p
       WHERE p.status::text = 'paid' AND p."itemRefundAmount" > 0`,
  },
  {
    code: "COMPLETED_BOOKING_WITHOUT_PAYOUT",
    title: "A paid completed booking or event line has no payout record",
    certainty: "check",
    sql: Prisma.sql`
      SELECT 'asset_booking' AS kind, b.id AS "bookingId", b.id AS "refId",
             b."totalAmount" AS amount, 'completed paid asset booking has no payout' AS detail,
             'Confirm the supplier obligation and payout history before recording a payout.' AS "suggestedAction"
        FROM asset_bookings b
        WHERE b.status::text = 'completed'
          AND b."stripePaymentId" IS NOT NULL
         AND b."totalAmount" > 0
         AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p."sourceType"::text = 'event_asset_transaction' AND p."sourceId" = b.id)
      UNION ALL
      SELECT 'service_booking', b.id, b.id, b."totalAmount",
             'completed paid service booking has no payout',
             'Confirm the supplier obligation and payout history before recording a payout.'
        FROM service_bookings b
        WHERE b.status::text = 'completed'
          AND b."stripePaymentId" IS NOT NULL
         AND b."totalAmount" > 0
         AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p."sourceType"::text = 'event_service_transaction' AND p."sourceId" = b.id)
      UNION ALL
      SELECT 'event_asset_transaction', t.id, t."bookingId", t."agreedPrice",
             'completed paid event asset line has no payout',
             'Confirm the supplier obligation and event settlement records before recording a payout.'
        FROM event_asset_transactions t JOIN bookings b ON b.id = t."bookingId"
        WHERE b.status::text = 'completed'
          AND b."stripePaymentId" IS NOT NULL
         AND t.status::text = 'completed' AND t."agreedPrice" > 0
         AND t."stripeTransferId" IS NULL
         AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p."sourceType"::text = 'event_asset_transaction' AND p."sourceId" = t.id)
      UNION ALL
      SELECT 'event_service_transaction', t.id, t."bookingId", t."agreedPrice",
             'completed paid event service line has no payout',
             'Confirm the supplier obligation and event settlement records before recording a payout.'
        FROM event_service_transactions t JOIN bookings b ON b.id = t."bookingId"
        WHERE b.status::text = 'completed'
          AND b."stripePaymentId" IS NOT NULL
         AND t.status::text = 'completed' AND t."agreedPrice" > 0
         AND t."stripeTransferId" IS NULL
         AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p."sourceType"::text = 'event_service_transaction' AND p."sourceId" = t.id)
      UNION ALL
      SELECT 'event_venue_transaction', t.id, t."bookingId", t."agreedPrice",
             'completed paid event venue line has no payout',
             'Confirm the venue obligation and event settlement records before recording a payout.'
        FROM event_venue_transactions t JOIN bookings b ON b.id = t."bookingId"
       WHERE b.status::text = 'completed' AND b."stripePaymentId" IS NOT NULL
         AND t.status::text = 'completed' AND t."agreedPrice" > 0
         AND t."stripeTransferId" IS NULL
         AND NOT EXISTS (SELECT 1 FROM payouts p WHERE p."sourceType"::text = 'event_venue_transaction' AND p."sourceId" = t.id)`,
  },
  {
    code: "INVESTOR_DEDUCTION_NOT_SHARED",
    title: "An owner refund deduction was not split with existing investor payouts",
    certainty: "check",
    sql: Prisma.sql`
      SELECT 'payout_deduction' AS kind, d.id AS "bookingId", d."sourceId" AS "refId",
             d.amount,
             'owner deduction is not shared although investor payouts exist for this source' AS detail,
             'Compare the owner and investor payout allocations with the refund deduction history.' AS "suggestedAction"
        FROM payout_deductions d
       WHERE d."sharedAt" IS NULL AND d."settledAt" IS NULL
         AND d."sourceType"::text IN ('event_venue_transaction', 'event_host_markup')
         AND EXISTS (SELECT 1 FROM payouts i WHERE i."sourceId" = d."sourceId"
                      AND i."sourceType"::text = 'investor_revenue_share')`,
  },
  {
    code: "INVOICE_REFUND_STATUS_MISMATCH",
    title: "Invoice status does not match recorded paid and refunded amounts",
    certainty: "check",
    sql: Prisma.sql`
      WITH paid AS (
        SELECT "invoiceId", SUM(amount) AS total
          FROM payments
         WHERE "invoiceId" IS NOT NULL AND status::text IN ('paid', 'partially_refunded', 'refunded')
         GROUP BY "invoiceId"
      ), refunded AS (
        SELECT p."invoiceId", SUM(r.amount) AS total
          FROM refunds r JOIN payments p ON p.id = r."paymentId"
         WHERE r.status::text = 'succeeded' AND p."invoiceId" IS NOT NULL
         GROUP BY p."invoiceId"
      ), expected AS (
        SELECT i.id, i.status::text AS actual,
               COALESCE(p.total, 0) AS paid, COALESCE(r.total, 0) AS refunded,
               CASE WHEN COALESCE(p.total, 0) <= 0 THEN NULL
                    WHEN COALESCE(r.total, 0) >= p.total THEN 'refunded'
                    WHEN COALESCE(r.total, 0) > 0 THEN 'partially_refunded'
                    ELSE 'paid' END AS should_be
          FROM invoices i LEFT JOIN paid p ON p."invoiceId" = i.id
          LEFT JOIN refunded r ON r."invoiceId" = i.id
      )
      SELECT 'invoice' AS kind, id AS "bookingId", id AS "refId",
             refunded AS amount,
             'invoice is ' || actual || ', paid ' || paid || ', refunded ' || refunded || '; amount-derived status is ' || should_be AS detail,
             'Compare Stripe payment and refund totals with the invoice state before reconciling it.' AS "suggestedAction"
        FROM expected
       WHERE should_be IS NOT NULL AND actual <> should_be`,
  },
];

function readOnly<T>(read: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return read(tx as Prisma.TransactionClient);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 120_000 },
  );
}

export function auditTarget(url = process.env.DATABASE_URL): { host: string; database: string } {
  if (!url) throw new Error("DATABASE_URL is not set");
  const parsed = new URL(url);
  return {
    host: `${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`,
    database: decodeURIComponent(parsed.pathname.slice(1)),
  };
}

export async function auditFinancialIntegrity(): Promise<FinancialAuditCheck[]> {
  return readOnly(async (tx) => {
    const result: FinancialAuditCheck[] = [];
    for (const { sql, ...check } of CHECKS) {
      result.push({ ...check, rows: await tx.$queryRaw<FinancialAuditRow[]>(sql) });
    }
    return result;
  });
}

export interface StripeAuditFinding {
  code: string;
  title: string;
  certainty: "certain" | "check";
  rows: FinancialAuditRow[];
}

/** Stripe is an optional, read-only comparison and refuses non-test keys. */
export async function auditStripeReadOnly(stripe: Stripe): Promise<StripeAuditFinding[]> {
  const transfers: Stripe.Transfer[] = [];
  for await (const transfer of stripe.transfers.list({ limit: 100 })) transfers.push(transfer);
  const refunds: Stripe.Refund[] = [];
  for await (const refund of stripe.refunds.list({ limit: 100 })) refunds.push(refund);

  const payoutRows = await readOnly((tx) => tx.payout.findMany({
    select: { id: true, sourceId: true, payoutAmount: true, currency: true, providerReference: true,
      sends: { select: { transferId: true } } },
  }));
  const refundRows = await readOnly((tx) => tx.refund.findMany({
    select: { id: true, amount: true, providerReference: true, providerIntent: true },
  }));
  const payoutIds = new Set(payoutRows.map((row) => row.id));
  const payoutTransferIds = new Set(payoutRows.flatMap((row) => [
    row.providerReference, ...row.sends.map((send) => send.transferId),
  ]).filter((id): id is string => Boolean(id)));
  const refundIds = new Set(refundRows.map((row) => row.id));
  const stripeRefundIds = new Set(refunds.map((refund) => refund.id));
  const stripeTransfersByPayout = new Map<string, Stripe.Transfer[]>();
  const unmatchedTransfers: FinancialAuditRow[] = [];
  for (const transfer of transfers) {
    const payoutId = transfer.metadata?.payoutId;
    const metadataMatchesPayout = payoutId ? payoutIds.has(payoutId) : false;
    if (metadataMatchesPayout) stripeTransfersByPayout.set(payoutId!, [...(stripeTransfersByPayout.get(payoutId!) ?? []), transfer]);
    if (!metadataMatchesPayout && !payoutTransferIds.has(transfer.id)) {
      unmatchedTransfers.push({ kind: "stripe_transfer", bookingId: transfer.id, refId: payoutId ?? null,
        amount: new Prisma.Decimal(fromStripeAmount(transfer.amount, transfer.currency).toFixed(2)),
        detail: "Stripe transfer has no matching payout id, send id or payout metadata", suggestedAction: "Identify its source and recipient in Stripe; do not create a payout from this report." });
    }
  }
  const duplicatePayoutTransfers: FinancialAuditRow[] = [];
  for (const [payoutId, items] of stripeTransfersByPayout) {
    if (items.length > 1) {
      const currencies = [...new Set(items.map((item) => item.currency.toUpperCase()))];
      const payout = payoutRows.find((row) => row.id === payoutId);
      const matchesPayoutCurrency = payout && currencies.length === 1 && payout.currency.toUpperCase() === currencies[0];
      duplicatePayoutTransfers.push({ kind: "payout", bookingId: payoutId, refId: payoutId,
        amount: matchesPayoutCurrency
          ? items.reduce((sum, item) => sum.plus(fromStripeAmount(item.amount, item.currency)), new Prisma.Decimal(0))
          : null,
        detail: `${items.length} Stripe transfers name the same payoutId; Stripe currencies ${currencies.join(", ")}; payout currency ${payout?.currency ?? "unknown"}`,
        suggestedAction: "Compare each transfer, currency and reversal with the payout ledger before any recovery." });
    }
  }
  const missingStripeTransfers: FinancialAuditRow[] = payoutRows.filter((row) =>
    row.providerReference && !transfers.some((transfer) => transfer.id === row.providerReference),
  ).map((row) => ({ kind: "payout", bookingId: row.id, refId: row.providerReference,
    amount: row.payoutAmount, detail: "payout providerReference was not found in the Stripe transfer list",
    suggestedAction: "Verify the Stripe account and transfer history; keep the current ledger unchanged until reviewed." }));

  const unmatchedRefunds: FinancialAuditRow[] = [];
  for (const refund of refunds) {
    const internalId = refund.metadata?.refundId;
    if (!refundRows.some((row) => row.providerReference === refund.id) && !refundIds.has(internalId ?? "")) {
      unmatchedRefunds.push({ kind: "stripe_refund", bookingId: refund.id, refId: internalId ?? null,
        amount: new Prisma.Decimal(fromStripeAmount(refund.amount, refund.currency).toFixed(2)),
        detail: "Stripe refund has no matching internal refund id or providerReference",
        suggestedAction: "Match its payment intent, amount and metadata to the booking before recording anything." });
    }
  }
  const missingStripeRefunds: FinancialAuditRow[] = refundRows.filter((row) =>
    row.providerReference && !stripeRefundIds.has(row.providerReference),
  ).map((row) => ({ kind: "refund", bookingId: row.id, refId: row.providerReference,
    amount: row.amount, detail: "internal refund providerReference was not found in the Stripe refund list",
    suggestedAction: "Verify this was the intended Stripe account and test-mode environment before changing the record." }));

  return [
    { code: "STRIPE_DUPLICATE_PAYOUT_TRANSFERS", title: "Stripe has multiple transfers naming one payout", certainty: "certain", rows: duplicatePayoutTransfers },
    { code: "STRIPE_TRANSFER_WITHOUT_PAYOUT", title: "Stripe transfer has no matching payout", certainty: "check", rows: unmatchedTransfers },
    { code: "PAYOUT_TRANSFER_MISSING_ON_STRIPE", title: "Payout transfer reference was not found in Stripe", certainty: "check", rows: missingStripeTransfers },
    { code: "STRIPE_REFUND_WITHOUT_INTERNAL_ROW", title: "Stripe refund has no matching internal refund", certainty: "check", rows: unmatchedRefunds },
    { code: "INTERNAL_REFUND_MISSING_ON_STRIPE", title: "Internal refund reference was not found in Stripe", certainty: "check", rows: missingStripeRefunds },
  ];
}

function checkExpectedTarget(args: string[]) {
  const expectedHost = args.find((arg) => arg.startsWith("--expect-host="))?.slice(14);
  const expectedDb = args.find((arg) => arg.startsWith("--expect-db="))?.slice(12);
  const target = auditTarget();
  if (!expectedHost || !expectedDb || target.host !== expectedHost || target.database !== expectedDb) {
    throw new Error(`Refusing to read ${target.host}/${target.database}; pass exact --expect-host and --expect-db values.`);
  }
  return target;
}

async function main() {
  const args = process.argv.slice(2);
  const target = checkExpectedTarget(args);
  const stripeRequested = args.includes("--stripe");
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (stripeRequested && !stripeKey?.startsWith("sk_test_")) {
    throw new Error("Stripe comparison requires a Stripe test-mode secret key (sk_test_...). No Stripe request was made.");
  }
  const scope = await auditScope();
  const bookingChanges = await auditBookingChanges();
  const checks = await auditFinancialIntegrity();
  const stripeChecks = stripeRequested ? await auditStripeReadOnly(new Stripe(stripeKey!)) : [];
  const report = { target, scope, bookingChanges, checks, stripeChecks,
    stripeStatus: stripeRequested ? "read-only test mode" : "not requested" };
  if (args.includes("--json")) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`Database: ${target.host}/${target.database}\nLooked at:`, scope);
    console.log(`Stripe comparison: ${report.stripeStatus}`);
    for (const group of [bookingChanges, checks, stripeChecks] as Array<AuditCheck[] | FinancialAuditCheck[] | StripeAuditFinding[]>) {
      for (const check of group) {
        console.log(`\n${check.code} (${check.certainty}): ${check.rows.length}\n  ${check.title}`);
        for (const row of check.rows) console.log(`  ${row.kind} ${row.bookingId}${row.refId ? ` [${row.refId}]` : ""}: ${row.amount ?? "-"} (${row.detail})${"suggestedAction" in row ? `; suggested action: ${row.suggestedAction}` : ""}`);
      }
    }
    console.log("\nNothing was changed.");
  }
}

if (typeof require !== "undefined" && require.main === module) {
  main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
}
