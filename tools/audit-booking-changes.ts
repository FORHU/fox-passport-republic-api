/**
 * Read-only audit of money moved by past booking changes (api#851).
 *
 * Until api#851 a change to a venue, gear or service booking was priced by
 * charging the whole booking again at the listing's price that day. It dropped
 * the discount, left the stored fee as it was, and recorded no payment for a
 * difference that was paid. This lists what that may have left behind, and the
 * same for package changes, whose paid difference the webhook doesn't settle
 * (api#873), for a person to decide on. It corrects nothing.
 *
 * It can't write: every query runs in one transaction the database holds
 * read-only. It makes no call to Stripe, and prints ids and amounts only, no
 * names or contact details. Works before and after the api#851 migration;
 * changes priced by the new rules are left out.
 *
 * Usage (the database named must be the one in DATABASE_URL, or it stops):
 *   pnpm exec tsx tools/audit-booking-changes.ts --expect-db=<name>
 *   pnpm exec tsx tools/audit-booking-changes.ts --expect-db=<name> --json
 *
 * `certain`: the records alone show it. `check`: they can't settle it, so
 * compare with Stripe or the listing's price at the time.
 */

import { Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";

export interface AuditRow {
  kind: string;
  bookingId: string;
  /** The change request, proposal or payout it is about. */
  refId: string | null;
  /** The amount in question, in the booking's currency. */
  amount: Prisma.Decimal | null;
  detail: string;
}

export interface AuditCheck {
  code: string;
  title: string;
  certainty: "certain" | "check";
  rows: AuditRow[];
}

/**
 * Changes made by the old rules, with the booking they are on. `priceQuote`
 * is read through to_jsonb because the column may not exist yet.
 */
const OLD_CHANGES = Prisma.sql`
  bookings_all AS (
    SELECT 'asset' AS kind, id, status::text AS status, "totalAmount" AS total,
           "platformFeeAmount" AS fee, "discountAmount" AS discount,
           COALESCE("stripePaymentId", "paymentTransactionId") AS intent
      FROM asset_bookings
    UNION ALL
    SELECT 'service', id, status::text, "totalAmount", "platformFeeAmount",
           "discountAmount", COALESCE("stripePaymentId", "paymentTransactionId")
      FROM service_bookings
    UNION ALL
    SELECT 'venue', id, status::text, "totalAmount", "platformFee", 0, NULL
      FROM bookings
  ),
  changes AS (
    SELECT r.id, b.kind, b.id AS booking_id, b.status AS booking_status,
           b.total, b.fee, b.discount, b.intent, r.status::text AS status,
           r."currentTotalAmount" AS old_total,
           r."proposedTotalAmount" AS new_total,
           r."priceDelta" AS delta, r."appliedAt" AS applied_at,
           r."deltaPaymentIntentId" AS delta_intent,
           r."deltaRefundId" AS delta_refund,
           (r."proposedStartDate" IS NULL AND r."proposedEndDate" IS NULL
             AND r."proposedQuantity" IS NULL) AS guests_only
      FROM booking_edit_requests r
      JOIN bookings_all b
        ON b.id = COALESCE(r."assetBookingId", r."serviceBookingId", r."bookingId")
     WHERE to_jsonb(r) ->> 'priceQuote' IS NULL
  )`;

interface Check {
  code: string;
  title: string;
  certainty: AuditCheck["certainty"];
  sql: Prisma.Sql;
}

const CHECKS: Check[] = [
  {
    code: "GUESTS_REPRICED",
    title:
      "Service booking charged or refunded for a new guest count, which never changes its price",
    certainty: "certain",
    sql: Prisma.sql`WITH ${OLD_CHANGES}
      SELECT kind, booking_id AS "bookingId", id AS "refId", delta AS amount,
             'total ' || old_total || ' to ' || new_total AS detail
        FROM changes
       WHERE applied_at IS NOT NULL AND kind = 'service' AND guests_only
         AND delta <> 0
       ORDER BY applied_at`,
  },
  {
    code: "REPRICED",
    title:
      "Whole booking priced again at that day's price: compare with the price first agreed",
    certainty: "check",
    sql: Prisma.sql`WITH ${OLD_CHANGES}
      SELECT kind, booking_id AS "bookingId", id AS "refId", delta AS amount,
             'total ' || old_total || ' to ' || new_total
             || CASE WHEN discount > 0
                     THEN '; its discount of ' || discount || ' was dropped'
                     ELSE '' END AS detail
        FROM changes
       WHERE applied_at IS NOT NULL AND delta <> 0
         AND NOT (kind = 'service' AND guests_only)
       ORDER BY applied_at`,
  },
  {
    code: "DIFFERENCE_MAYBE_PAID_NOT_APPLIED",
    title:
      "Approved change never made, with a payment open at Stripe: check whether it was paid",
    certainty: "check",
    sql: Prisma.sql`WITH ${OLD_CHANGES}
      SELECT kind, booking_id AS "bookingId", id AS "refId", delta AS amount,
             'Stripe payment ' || delta_intent AS detail
        FROM changes
       WHERE applied_at IS NULL AND delta_intent IS NOT NULL
      UNION ALL
      SELECT 'package', p."bookingId", p.id, p."priceDelta",
             'Stripe payment ' || p."deltaPaymentIntentId"
             || '; proposal ' || p.status::text
        FROM event_edit_proposals p
       WHERE p.status::text <> 'accepted'
         AND p."deltaPaymentIntentId" IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM refunds f
            WHERE f."bookingId" = p."bookingId" AND f.amount = p."priceDelta"
              AND f.reason LIKE 'Event change not applied%')
       ORDER BY 1, 2`,
  },
  {
    code: "DIFFERENCE_PAID_NOT_RECORDED",
    title:
      "Difference paid and the change made, but FoxPassport has no payment record",
    certainty: "certain",
    sql: Prisma.sql`WITH ${OLD_CHANGES}
      SELECT kind, booking_id AS "bookingId", id AS "refId", delta AS amount,
             'Stripe payment ' || delta_intent AS detail
        FROM changes
       WHERE applied_at IS NOT NULL AND delta_intent IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM payments p
                          WHERE p."providerReference" = delta_intent)
      UNION ALL
      SELECT 'package', e."bookingId", e.id, e."priceDelta",
             'Stripe payment ' || e."deltaPaymentIntentId"
        FROM event_edit_proposals e
       WHERE e.status::text = 'accepted'
         AND e."deltaPaymentIntentId" IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM payments p
                          WHERE p."providerReference" = e."deltaPaymentIntentId")
       ORDER BY 1, 2`,
  },
  {
    code: "REDUCTION_NOT_REFUNDED",
    title: "Total went down, but no refund that went through is on record",
    certainty: "check",
    sql: Prisma.sql`WITH ${OLD_CHANGES}
      SELECT kind, booking_id AS "bookingId", id AS "refId", -delta AS amount,
             CASE WHEN delta_refund IS NULL THEN 'no Stripe refund'
                  ELSE 'refund ' || delta_refund || ' is '
                       || COALESCE((SELECT f.status::text FROM refunds f
                                     WHERE f."providerReference" = delta_refund),
                                   'not on record') END AS detail
        FROM changes
       WHERE applied_at IS NOT NULL AND delta < 0
         AND NOT EXISTS (SELECT 1 FROM refunds f
                          WHERE f."providerReference" = delta_refund
                            AND f.status::text = 'succeeded')
       ORDER BY applied_at`,
  },
  {
    code: "REFUNDED_MORE_THAN_PAID",
    title: "Refunds on record come to more than the payments on record",
    certainty: "check",
    // An unrecorded difference counts as paid: it is its own finding above.
    sql: Prisma.sql`WITH ${OLD_CHANGES},
      paid AS (
        SELECT booking_id, SUM(amount) AS amount FROM (
          SELECT COALESCE(p."assetBookingId", p."serviceBookingId", i."sourceId")
                   AS booking_id, p.amount
            FROM payments p
            LEFT JOIN LATERAL (
              SELECT it."sourceId" FROM invoice_items it
               WHERE it."invoiceId" = p."invoiceId"
                 AND it."sourceType"::text = 'booking' LIMIT 1) i ON TRUE
           WHERE p.status::text IN ('paid', 'refunded', 'partially_refunded')
          UNION ALL
          SELECT c.booking_id, c.delta FROM changes c
           WHERE c.applied_at IS NOT NULL AND c.delta_intent IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM payments p
                              WHERE p."providerReference" = c.delta_intent)
        ) x WHERE booking_id IS NOT NULL GROUP BY booking_id),
      back AS (
        SELECT COALESCE("assetBookingId", "serviceBookingId", "bookingId")
                 AS booking_id, SUM(amount) AS amount
          FROM refunds WHERE status::text IN ('succeeded', 'pending')
         GROUP BY 1)
      SELECT DISTINCT c.kind, c.booking_id AS "bookingId", NULL AS "refId",
             back.amount - paid.amount AS amount,
             'paid ' || paid.amount || ', refunded ' || back.amount AS detail
        FROM changes c
        JOIN paid ON paid.booking_id = c.booking_id
        JOIN back ON back.booking_id = c.booking_id
       WHERE c.applied_at IS NOT NULL AND back.amount > paid.amount
       ORDER BY 1, 2`,
  },
  {
    code: "CANCELLED_AFTER_CHANGE",
    title:
      "Cancelled after a paid change: the refund came from the first payment only",
    certainty: "check",
    sql: Prisma.sql`WITH ${OLD_CHANGES}
      SELECT DISTINCT kind, booking_id AS "bookingId", NULL AS "refId",
             (SELECT SUM(f.amount) FROM refunds f
               WHERE booking_id IN (f."assetBookingId", f."serviceBookingId",
                                    f."bookingId")
                 AND f.status::text IN ('succeeded', 'pending')) AS amount,
             'booking total ' || total || '; failed refunds: '
             || (SELECT COUNT(*) FROM refunds f
                  WHERE booking_id IN (f."assetBookingId", f."serviceBookingId",
                                       f."bookingId")
                    AND f.status::text = 'failed') AS detail
        FROM changes
       WHERE applied_at IS NOT NULL AND delta_intent IS NOT NULL
         AND booking_status = 'cancelled'
       ORDER BY 1, 2`,
  },
  {
    code: "FEE_NOT_UPDATED",
    title:
      "Platform fee on record is from before the change: the old code changed the total and never the fee",
    certainty: "certain",
    sql: Prisma.sql`WITH ${OLD_CHANGES}
      SELECT DISTINCT kind, booking_id AS "bookingId", NULL AS "refId",
             fee AS amount, 'booking total now ' || total AS detail
        FROM changes
       WHERE applied_at IS NOT NULL AND delta <> 0
       ORDER BY 1, 2`,
  },
  {
    code: "PAYOUT_AFTER_CHANGE",
    title:
      "Provider payout on a changed booking: its fee, and any dropped discount, were not worked out again",
    certainty: "check",
    sql: Prisma.sql`WITH ${OLD_CHANGES}
      SELECT DISTINCT c.kind, c.booking_id AS "bookingId", o.id AS "refId",
             o."payoutAmount" AS amount,
             'payout ' || o.status::text || '; booking total ' || c.total
             || ', fee on record ' || c.fee || ', discount on record '
             || c.discount || ', reversed ' || o."reversedAmount" AS detail
        FROM changes c
        JOIN payouts o
          ON o."sourceId" = c.booking_id
          OR o."sourceId" IN (SELECT v.id FROM event_venue_transactions v
                               WHERE v."bookingId" = c.booking_id)
       WHERE c.applied_at IS NOT NULL AND c.delta <> 0
         AND o."sourceType"::text <> 'investor_revenue_share'
       ORDER BY 1, 2`,
  },
];

/** How much there was to check, so that finding nothing means something. */
export interface AuditScope {
  bookings: number;
  changeRequests: number;
  appliedChanges: number;
  /** Changes this audit covers: made by the old rules. */
  appliedByOldRules: number;
  packageProposals: number;
  acceptedPackageProposals: number;
  refunds: number;
  payouts: number;
}

export async function auditScope(): Promise<AuditScope> {
  return readOnly(async (tx) => {
    const [row] = await tx.$queryRaw<AuditScope[]>`
      SELECT (SELECT COUNT(*) FROM bookings)::int
               + (SELECT COUNT(*) FROM asset_bookings)::int
               + (SELECT COUNT(*) FROM service_bookings)::int AS bookings,
             (SELECT COUNT(*) FROM booking_edit_requests)::int AS "changeRequests",
             (SELECT COUNT(*) FROM booking_edit_requests
               WHERE "appliedAt" IS NOT NULL)::int AS "appliedChanges",
             (SELECT COUNT(*) FROM booking_edit_requests r
               WHERE "appliedAt" IS NOT NULL
                 AND to_jsonb(r) ->> 'priceQuote' IS NULL)::int
               AS "appliedByOldRules",
             (SELECT COUNT(*) FROM event_edit_proposals)::int
               AS "packageProposals",
             (SELECT COUNT(*) FROM event_edit_proposals
               WHERE status::text = 'accepted')::int
               AS "acceptedPackageProposals",
             (SELECT COUNT(*) FROM refunds)::int AS refunds,
             (SELECT COUNT(*) FROM payouts)::int AS payouts`;
    return row;
  });
}

/** One read-only snapshot: the database itself refuses any write in it. */
function readOnly<T>(
  read: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return read(tx as Prisma.TransactionClient);
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      timeout: 120_000,
    },
  );
}

export async function auditBookingChanges(): Promise<AuditCheck[]> {
  return readOnly(async (tx) => {
    const out: AuditCheck[] = [];
    for (const { sql, ...check } of CHECKS) {
      out.push({ ...check, rows: await tx.$queryRaw<AuditRow[]>(sql) });
    }
    return out;
  });
}

/** Host and database only, to be sure it is the one that was meant. */
function target(): string {
  const url = new URL(process.env.DATABASE_URL!);
  return `${url.hostname}${url.pathname}`;
}

async function main() {
  const expected = process.argv
    .find((a) => a.startsWith("--expect-db="))
    ?.slice("--expect-db=".length);
  if (!expected || !target().endsWith(`/${expected}`)) {
    throw new Error(
      `This would read ${target()}. Say so with --expect-db=<database name>.`,
    );
  }
  const scope = await auditScope();
  const checks = await auditBookingChanges();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({ target: target(), scope, checks }, null, 2));
    return;
  }
  console.log(`Database: ${target()}\nLooked at:`, scope);
  for (const { code, title, certainty, rows } of checks) {
    console.log(`\n${code} (${certainty}): ${rows.length}\n  ${title}`);
    for (const r of rows) {
      console.log(
        `  ${r.kind} booking ${r.bookingId}` +
          `${r.refId ? ` [${r.refId}]` : ""}: ${r.amount ?? "-"} (${r.detail})`,
      );
    }
  }
  console.log("\nNothing was changed.");
}

if (typeof require !== "undefined" && require.main === module) {
  main()
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
