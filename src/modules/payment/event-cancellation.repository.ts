import { InvoiceStatus, Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";

/**
 * The invoice items an Event cancellation refunded, with their Event. It
 * records a refund for every line it settles, also of nothing, and only it
 * names the invoice item without a transaction (an admin's refund names both),
 * so a cancellation is known by its own rows (api#936).
 */
const CANCELLED = Prisma.sql`
  SELECT i."invoiceId", e.id AS "eventId"
  FROM refunds r
  JOIN invoice_items i ON i.id = r."invoiceItemId"
  LEFT JOIN event_asset_transactions a ON a.id = i."sourceId"
  LEFT JOIN event_service_transactions s ON s.id = i."sourceId"
  LEFT JOIN event_venue_transactions v ON v.id = i."sourceId"
  JOIN events e ON e.id = COALESCE(a."eventId", s."eventId", v."eventId")
  WHERE r."assetTransactionId" IS NULL
    AND r."serviceTransactionId" IS NULL
    AND r."venueTransactionId" IS NULL
    AND e."eventStatus" = 'cancelled'`;

/** Starts the key of the refund a sponsorship's cancellation sends. */
export const SPONSORSHIP_CANCEL = "sponsorship-cancel-";

/** The invoices of cancelled sponsorships, known the same way (api#956). */
const CANCELLED_SPONSORSHIPS = Prisma.sql`
  SELECT i."invoiceId"
  FROM refunds r
  JOIN invoice_items i ON i.id = r."invoiceItemId"
  WHERE i."sourceType" = 'sponsorship'
    AND starts_with(r."sendKey", ${SPONSORSHIP_CANCEL})`;

/**
 * Invoices of cancelled Events and sponsorships whose status isn't what their refunds say.
 * Issued and pending refunds went back, or are on their way; a failed one
 * didn't. A payment marked refunded may have been given back in Stripe's
 * dashboard, with no refund of ours, so it counts whole but for what failed.
 */
const stale = (only: Prisma.Sql, take: number) => Prisma.sql`
  WITH cancelled AS (${CANCELLED}),
  went AS (
    SELECT "paymentId",
      COALESCE(SUM(amount) FILTER (WHERE status <> 'failed'), 0) AS given,
      COALESCE(SUM(amount) FILTER (WHERE status = 'failed'), 0) AS failed
    FROM refunds WHERE "paymentId" IS NOT NULL GROUP BY 1
  ),
  held AS (
    SELECT p."invoiceId", SUM(p.amount) AS whole,
      SUM(CASE WHEN p.status = 'refunded'
        THEN GREATEST(p.amount - COALESCE(w.failed, 0), COALESCE(w.given, 0))
        ELSE COALESCE(w.given, 0) END) AS given
    FROM payments p LEFT JOIN went w ON w."paymentId" = p.id
    WHERE p.status IN ('paid', 'partially_refunded', 'refunded')
    GROUP BY 1
  ),
  derived AS (
    SELECT n.id, n.status::text AS was,
      CASE WHEN h.given >= h.whole THEN 'refunded'
        WHEN h.given > 0 THEN 'partially_refunded'
        ELSE 'paid' END AS status
    FROM invoices n JOIN held h ON h."invoiceId" = n.id
    -- Not one retired when another invoice was paid instead of it.
    WHERE n.status IN ('paid', 'partially_refunded', 'refunded') AND ${only}
      AND (n.id IN (${CANCELLED_SPONSORSHIPS}) OR EXISTS (
        SELECT 1 FROM invoice_items i
        LEFT JOIN event_asset_transactions a ON a.id = i."sourceId"
        LEFT JOIN event_service_transactions s ON s.id = i."sourceId"
        LEFT JOIN event_venue_transactions v ON v.id = i."sourceId"
        LEFT JOIN bookings b ON b.id = i."sourceId"
        WHERE i."invoiceId" = n.id
          AND COALESCE(a."eventId", s."eventId", v."eventId", b."eventId")
            IN (SELECT "eventId" FROM cancelled)
      ))
  )
  SELECT id, status FROM derived WHERE status <> was ORDER BY id LIMIT ${take}`;

type Stale = { id: string; status: InvoiceStatus };

/**
 * What follows from the cancellation of an Event, or of a sponsorship, once its
 * refunds are recorded (api#936, api#956): worked out from those refunds, so it can be repeated at any time.
 */
export default class EventCancellationRepo {
  /**
   * Brings the invoice of a cancelled Event or sponsorship in line with its refunds. Leaves
   * any other invoice alone.
   */
  static async syncInvoice(id: string): Promise<void> {
    await prisma.$transaction(async (tx) => {
      // Read once the invoice is held, so the last one to write has seen every
      // refund.
      await tx.$executeRaw`SELECT id FROM invoices WHERE id = ${id} FOR UPDATE`;
      const [row] = await tx.$queryRaw<Stale[]>(
        stale(Prisma.sql`n.id = ${id}`, 1),
      );
      if (!row) return;
      await tx.invoice.update({ where: { id }, data: { status: row.status } });
    });
  }

  /**
   * After a refund changed. Never throws: the refund itself is saved, and the
   * sweep does this again.
   */
  static async refundChanged(refund: {
    id: string;
    paymentId: string | null;
  }): Promise<void> {
    if (!refund.paymentId) return;
    try {
      const payment = await prisma.payment.findUnique({
        where: { id: refund.paymentId },
        select: { invoiceId: true },
      });
      if (payment?.invoiceId) await this.syncInvoice(payment.invoiceId);
    } catch (e) {
      console.error(`Invoice of refund ${refund.id} not updated`, e);
    }
  }

  /** The sweep's: what a cancellation that stopped halfway left undone. */
  static async finishMissed(take: number): Promise<void> {
    await prisma.$executeRaw`
      DELETE FROM voucher_redemptions
      WHERE "invoiceId" IN (SELECT "invoiceId" FROM (${CANCELLED}) c)
        OR "invoiceId" IN (${CANCELLED_SPONSORSHIPS})`;
    const missed = await prisma.$queryRaw<Stale[]>(
      stale(Prisma.sql`TRUE`, take),
    );
    for (const { id } of missed) {
      await this.syncInvoice(id).catch((e) =>
        console.error(`Invoice ${id} of a cancellation not updated`, e),
      );
    }
  }
}
