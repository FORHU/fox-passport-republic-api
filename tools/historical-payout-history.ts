/**
 * The rest of the Owner's report (api#984): every booking that was ever paid
 * for, what was refunded and paid out, and records that don't add up. Reads
 * only; run by report-historical-payouts.ts. Ids and amounts, never names.
 */
import { Prisma } from "@prisma/client";
import type { prisma as Client } from "../src/utils/prisma";

type Kind = "asset" | "service" | "event";
type Money = Record<string, string>;
interface Row {
  kind: Kind;
  id: string;
  status: string;
  demo: boolean;
  currency: string;
  price: Prisma.Decimal;
  received: Prisma.Decimal;
  refunded: Prisma.Decimal;
  paidOut: Prisma.Decimal;
  payouts: number;
  disputed: boolean;
}

/** Each booking with its payments, refunds, payouts and disputes. */
const BOOKINGS = Prisma.sql`
  WITH line AS (
    SELECT id, "bookingId" FROM event_asset_transactions
    UNION ALL SELECT id, "bookingId" FROM event_service_transactions
    UNION ALL SELECT id, "bookingId" FROM event_venue_transactions
  ), bk AS (
    SELECT 'event' AS kind, b.id, b.status::text AS status,
           b."isSeed" OR u."isSeed" AS demo, b."stripePaymentId" AS pi,
           b."totalAmount" AS price
      FROM bookings b JOIN users u ON u.id = b."userId"
    UNION ALL
    SELECT 'asset', b.id, b.status::text, u."isSeed", b."stripePaymentId", b."totalAmount"
      FROM asset_bookings b JOIN users u ON u.id = b."userId"
    UNION ALL
    SELECT 'service', b.id, b.status::text, u."isSeed", b."stripePaymentId", b."totalAmount"
      FROM service_bookings b JOIN users u ON u.id = b."userId"
  ), link AS (
    SELECT p.id AS pay, p."assetBookingId" AS booking FROM payments p
     WHERE p."assetBookingId" IS NOT NULL
    UNION SELECT p.id, p."serviceBookingId" FROM payments p
     WHERE p."serviceBookingId" IS NOT NULL
    UNION SELECT p.id, COALESCE(l."bookingId", i."sourceId")
      FROM payments p JOIN invoice_items i ON i."invoiceId" = p."invoiceId"
      LEFT JOIN line l ON l.id = i."sourceId"
     WHERE i."sourceType"::text <> 'sponsorship'
    UNION SELECT p.id, bk.id FROM payments p JOIN bk ON bk.pi = p."providerReference"
  ), refund_of AS (
    SELECT DISTINCT r.id, r.amount,
           COALESCE(r."bookingId", r."assetBookingId", r."serviceBookingId",
                    la."bookingId", k.booking) AS booking
      FROM refunds r
      LEFT JOIN line la ON la.id = COALESCE(r."assetTransactionId", r."serviceTransactionId", r."venueTransactionId")
      LEFT JOIN link k ON k.pay = r."paymentId"
     WHERE r.status::text = 'succeeded'
  ), payout_of AS (
    SELECT o.*, COALESCE(l."bookingId", o."sourceId") AS booking
      FROM payouts o LEFT JOIN line l ON l.id = o."sourceId"
  )`;

const total = <T>(
  rows: T[],
  key: (r: T) => string,
  amount: (r: T) => Prisma.Decimal,
): Money => {
  const sums = new Map<string, Prisma.Decimal>();
  for (const r of rows) {
    sums.set(
      key(r),
      (sums.get(key(r)) ?? new Prisma.Decimal(0)).add(amount(r)),
    );
  }
  return Object.fromEntries([...sums].map(([k, v]) => [k, v.toFixed(2)]));
};
const byKind = (rows: Row[]) => ({
  total: rows.length,
  asset: rows.filter((r) => r.kind === "asset").length,
  service: rows.filter((r) => r.kind === "service").length,
  event: rows.filter((r) => r.kind === "event").length,
});
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

export async function reportHistory(prisma: typeof Client) {
  const all = await prisma.$queryRaw<Row[]>`
    ${BOOKINGS}
    SELECT bk.kind, bk.id, bk.status, bk.demo, bk.price,
      COALESCE((SELECT min(v.currency) FROM link k JOIN payments p ON p.id = k.pay
                 JOIN invoices v ON v.id = p."invoiceId" WHERE k.booking = bk.id), 'PHP') AS currency,
      COALESCE((SELECT sum(p.amount) FROM link k JOIN payments p ON p.id = k.pay
                 WHERE k.booking = bk.id
                   AND p.status::text IN ('paid', 'partially_refunded', 'refunded')), 0) AS received,
      COALESCE((SELECT sum(r.amount) FROM refund_of r WHERE r.booking = bk.id), 0) AS refunded,
      COALESCE((SELECT sum(o."payoutAmount" - o."reversedAmount") FROM payout_of o
                 WHERE o.booking = bk.id AND o.status::text = 'paid'), 0) AS "paidOut",
      (SELECT count(*)::int FROM payout_of o WHERE o.booking = bk.id) AS payouts,
      bk.status = 'disputed'
        OR EXISTS (SELECT 1 FROM booking_problems x WHERE x."bookingId" = bk.id AND x.status::text = 'open')
        OR EXISTS (SELECT 1 FROM agreement_disputes x WHERE x."bookingId" = bk.id AND x.status::text = 'open')
        OR EXISTS (SELECT 1 FROM payment_disputes x
                    WHERE x.status NOT IN ('won', 'warning_closed')
                      AND (x."paymentIntentId" = bk.pi
                           OR x."paymentId" IN (SELECT k.pay FROM link k WHERE k.booking = bk.id))) AS disputed
      FROM bk ORDER BY bk.id`;

  const real = all.filter((r) => !r.demo);
  const paid = real.filter((r) => r.received.gt(0));
  const live = ["confirmed", "active", "completed", "disputed"];
  const kept = (r: Row) => r.received.sub(r.refunded);

  const [
    payouts,
    strayPayments,
    strayChargebacks,
    reused,
    sentTwice,
    oldTransfers,
  ] = await Promise.all([
    prisma.payout.findMany({
      where: { providerUser: { isSeed: false } },
      select: {
        status: true,
        sourceType: true,
        currency: true,
        payoutAmount: true,
      },
    }),
    // Not a booking or a sponsorship: something was deleted or never linked.
    prisma.$queryRaw<{ id: string }[]>`
        ${BOOKINGS}
        SELECT p.id FROM payments p
         WHERE p.status::text IN ('paid', 'partially_refunded', 'refunded')
           AND NOT EXISTS (SELECT 1 FROM link k JOIN bk ON bk.id = k.booking WHERE k.pay = p.id)
           AND NOT EXISTS (SELECT 1 FROM invoice_items i WHERE i."invoiceId" = p."invoiceId"
                            AND i."sourceType"::text = 'sponsorship')
         ORDER BY p.id`,
    prisma.paymentDispute.findMany({
      where: { paymentId: null },
      select: { id: true },
    }),
    prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM payouts WHERE "providerReference" IN (
          SELECT "providerReference" FROM payouts WHERE "providerReference" IS NOT NULL
           GROUP BY 1 HAVING count(*) > 1) ORDER BY id`,
    prisma.$queryRaw<{ id: string }[]>`
        SELECT "payoutId" AS id FROM payout_sends WHERE outcome::text = 'sent'
         GROUP BY 1 HAVING count(*) > 1 ORDER BY 1`,
    // Paid by the transfer kept on the line, and again by a payout.
    prisma.$queryRaw<{ id: string }[]>`
        SELECT o.id FROM payouts o JOIN (
          SELECT id, "stripeTransferId" AS t FROM event_asset_transactions
          UNION ALL SELECT id, "stripeTransferId" FROM event_service_transactions
          UNION ALL SELECT id, "stripeTransferId" FROM event_venue_transactions
        ) l ON l.id = o."sourceId"
         WHERE o.status::text = 'paid' AND l.t IS NOT NULL
           AND l.t IS DISTINCT FROM o."providerReference" ORDER BY o.id`,
  ]);

  const investors = payouts.filter(
    (p) => p.sourceType === "investor_revenue_share",
  );
  return {
    demoBookingsLeftOut: all.length - real.length,
    paidBookings: byKind(paid),
    receivedByCurrency: total(
      paid,
      (r) => r.currency,
      (r) => r.received,
    ),
    settled: byKind(paid.filter((r) => r.paidOut.gt(0))),
    fullyRefunded: byKind(paid.filter((r) => kept(r).lte(0))),
    partlyRefunded: byKind(
      paid.filter((r) => r.refunded.gt(0) && kept(r).gt(0)),
    ),
    cancelledAfterPaying: byKind(paid.filter((r) => r.status === "cancelled")),
    openDisputes: ids(real.filter((r) => r.disputed)),
    payoutsByStatus: total(
      payouts,
      (p) => `${p.status} ${p.currency}`,
      (p) => p.payoutAmount,
    ),
    investorPayoutsByStatus: total(
      investors,
      (p) => `${p.status} ${p.currency}`,
      (p) => p.payoutAmount,
    ),
    // Each needs a person; none of it says what happened at Stripe.
    possibleDuplicatePayouts: {
      sameTransferOnTwoPayouts: ids(reused),
      sentMoreThanOnce: ids(sentTwice),
      paidByOldTransferToo: ids(oldTransfers),
      bookingPaidOutMoreThanKept: ids(
        real.filter((r) => r.paidOut.gt(0) && r.paidOut.gt(kept(r))),
      ),
    },
    discrepancies: {
      bookingWithoutPayment: ids(
        real.filter(
          (r) =>
            live.includes(r.status) && r.price.gt(0) && r.received.isZero(),
        ),
      ),
      cancelledButMoneyKept: ids(
        paid.filter((r) => r.status === "cancelled" && kept(r).gt(0)),
      ),
      refundedMoreThanReceived: ids(real.filter((r) => kept(r).lt(0))),
      completedWithoutPayout: ids(
        paid.filter(
          (r) => r.status === "completed" && !r.payouts && kept(r).gt(0),
        ),
      ),
      paymentWithoutBooking: ids(strayPayments),
      chargebackWithoutPayment: ids(strayChargebacks),
    },
  };
}
