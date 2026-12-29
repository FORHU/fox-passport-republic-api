/**
 * Read-only: what the payout rule would pay for bookings that already ended
 * (api#984, Owner's decision D14). Run it before a release. It lists every
 * booking, what each provider and investor would get, and what needs a look.
 *
 * It can't change anything: PostgreSQL refuses writes on its connection, which
 * is checked before the first query, and it gets no Stripe key. On another
 * computer's database it also refuses a login that could write. It prints ids
 * and amounts, never names or emails.
 *
 *   pnpm exec tsx tools/report-historical-payouts.ts \
 *     --expect-host=127.0.0.1:5433 --expect-db=foxpassportrepublic_copy [--json]
 *
 * The --json output, cut down to the bookings the Owner approves, is the input
 * of tools/settle-approved-bookings.ts. See docs/HISTORICAL-PAYOUTS.md.
 */
import { Prisma } from "@prisma/client";
import { reportHistory } from "./historical-payout-history";
import { checkTarget } from "./historical-payout-target";

export type HistoricalKind = "asset" | "service" | "event";
export type Flag =
  | "NO_PAYMENT_FOUND"
  | "SEEDED"
  | "REFUNDED"
  | "PAYS_MORE_THAN_RECEIVED"
  | "PROVIDER_CANT_BE_PAID_YET"
  | "PROVIDER_ON_HOLD"
  | "PAYOUT_ALREADY_RECORDED";

/** Never settled by the tool, and not counted as confirmed. */
export const NEEDS_A_PERSON: Flag[] = [
  "NO_PAYMENT_FOUND",
  "SEEDED",
  "PAYS_MORE_THAN_RECEIVED",
  "PAYOUT_ALREADY_RECORDED",
];

export interface HistoricalPayee {
  providerId: string;
  sourceType: string;
  sourceId: string;
  amount: string;
}
export interface HistoricalBooking {
  kind: HistoricalKind;
  bookingId: string;
  endedAt: string;
  currency: string;
  received: string;
  refunded: string;
  payees: HistoricalPayee[];
  total: string;
  /** Null: the sweep would complete and pay it now. */
  waitsFor: string | null;
  flags: Flag[];
}
export interface WaitingPayout {
  payoutId: string;
  providerId: string;
  sourceType: string;
  currency: string;
  amount: string;
  /** Null: the payout sweep would send it now. */
  waitsFor: string | null;
}
type Totals = Record<string, string>;

const PAID = ["paid", "partially_refunded", "refunded"] as const;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const D = (n: Prisma.Decimal.Value = 0) => new Prisma.Decimal(n);

function sum<T>(
  rows: T[],
  key: (row: T) => string,
  amount: (row: T) => string,
): Totals {
  const totals = new Map<string, Prisma.Decimal>();
  for (const row of rows) {
    totals.set(key(row), (totals.get(key(row)) ?? D()).add(amount(row)));
  }
  return Object.fromEntries(
    [...totals]
      .sort(([, a], [, b]) => b.comparedTo(a))
      .map(([k, v]) => [k, v.toFixed(2)]),
  );
}

export async function reportHistoricalPayouts(now = new Date()) {
  const { prisma } = await import("../src/utils/prisma");
  const { default: PayoutSvc } =
    await import("../src/modules/payout/payout.service");
  const { default: Eligibility } =
    await import("../src/modules/payout/payout-eligibility.repository");
  const { default: AssetRepo } =
    await import("../src/modules/asset-booking/asset-booking.repository");
  const { default: ServiceRepo } =
    await import("../src/modules/service-booking/service-booking.repository");
  const { default: PayableRepo } =
    await import("../src/modules/payment/payable.repository");
  const ALL = 1_000_000;

  const read = async (
    kind: HistoricalKind,
    bookingId: string,
    b: {
      endedAt: Date;
      isSeed: boolean;
      stripePaymentId: string | null;
      waitsFor?: string | null;
    },
  ): Promise<HistoricalBooking> => {
    const orders =
      kind === "event"
        ? await PayoutSvc.previewEventBooking(bookingId)
        : await PayoutSvc.itemDue(kind, bookingId).then((due) =>
            due ? [{ ...due, amount: due.amount.toNumber() }] : [],
          );
    const payees = orders.map((o) => ({
      providerId: o.providerId,
      sourceType: o.sourceType as string,
      sourceId: o.sourceId,
      amount: D(o.amount).toFixed(2),
    }));
    const sourceIds = [bookingId, ...payees.map((p) => p.sourceId)];
    const providerIds = [...new Set(payees.map((p) => p.providerId))];
    const lines = { in: sourceIds };
    const [payments, refunds, recorded, holds, unpaidable] = await Promise.all([
      prisma.payment.findMany({
        where: {
          status: { in: [...PAID] },
          OR: [
            { assetBookingId: bookingId },
            { serviceBookingId: bookingId },
            { invoice: { items: { some: { sourceId: lines } } } },
            // Older bookings are linked only by their own Stripe id.
            ...(b.stripePaymentId
              ? [{ providerReference: b.stripePaymentId }]
              : []),
          ],
        },
        select: { amount: true },
      }),
      prisma.refund.findMany({
        where: {
          status: "succeeded",
          OR: [
            { bookingId },
            { assetBookingId: bookingId },
            { serviceBookingId: bookingId },
            { assetTransactionId: lines },
            { serviceTransactionId: lines },
            { venueTransactionId: lines },
          ],
        },
        select: { amount: true },
      }),
      prisma.payout.count({ where: { sourceId: lines } }),
      prisma.payoutHold.count({
        where: { userId: { in: providerIds }, releasedAt: null },
      }),
      prisma.user.count({
        where: { id: { in: providerIds }, stripePayoutsEnabled: false },
      }),
    ]);
    const add = (rows: { amount: Prisma.Decimal }[]) =>
      rows.reduce((s, r) => s.add(r.amount), D());
    const total = payees.reduce((s, p) => s.add(p.amount), D());
    const received = add(payments);
    const refunded = add(refunds);
    const flags: Flag[] = [];
    if (received.isZero()) flags.push("NO_PAYMENT_FOUND");
    if (b.isSeed) flags.push("SEEDED");
    if (refunded.gt(0)) flags.push("REFUNDED");
    if (total.gt(received.sub(refunded))) flags.push("PAYS_MORE_THAN_RECEIVED");
    if (unpaidable) flags.push("PROVIDER_CANT_BE_PAID_YET");
    if (holds) flags.push("PROVIDER_ON_HOLD");
    if (recorded) flags.push("PAYOUT_ALREADY_RECORDED");
    const delays = await Promise.all(
      orders.map((o) => Eligibility.of(o, now).then((e) => e.delay)),
    );
    return {
      kind,
      bookingId,
      endedAt: b.endedAt.toISOString(),
      currency: await PayableRepo.chargedCurrency(
        payees[0]?.sourceId ?? bookingId,
      ),
      received: received.toFixed(2),
      refunded: refunded.toFixed(2),
      payees,
      total: total.toFixed(2),
      // Not completed is what the sweep is about to change.
      waitsFor:
        delays.find((d) => d && d !== "booking_not_completed") ??
        b.waitsFor ??
        null,
      flags,
    };
  };

  const seeded = { user: { select: { isSeed: true } } } as const;
  const [gear, services] = await Promise.all([
    AssetRepo.findDueToComplete(now, ALL),
    ServiceRepo.findDueToComplete(now, ALL),
  ]);
  const bookings: HistoricalBooking[] = [];
  for (const { id } of gear) {
    const b = await prisma.assetBooking.findUniqueOrThrow({
      where: { id },
      include: seeded,
    });
    bookings.push(
      await read("asset", id, {
        endedAt: b.endDate,
        isSeed: b.user.isSeed,
        stripePaymentId: b.stripePaymentId,
      }),
    );
  }
  for (const { id } of services) {
    const b = await prisma.serviceBooking.findUniqueOrThrow({
      where: { id },
      include: seeded,
    });
    bookings.push(
      await read("service", id, {
        endedAt: b.endDate ?? b.scheduledDate,
        isSeed: b.user.isSeed,
        stripePaymentId: b.stripePaymentId,
      }),
    );
  }
  // Every unattended event, also those the daily job has not flagged yet.
  for (const b of await prisma.booking.findMany({
    where: {
      status: { in: ["confirmed", "active"] },
      endAt: { lte: new Date(now.getTime() - WEEK) },
      event: { bookings: { none: { checkedIn: true } } },
    },
    include: { ...seeded, event: { select: { reviewFlaggedAt: true } } },
    orderBy: { endAt: "asc" },
  })) {
    bookings.push(
      await read("event", b.id, {
        endedAt: b.endAt,
        isSeed: b.isSeed || b.user.isSeed,
        stripePaymentId: b.stripePaymentId,
        // Admins see it for review first; the daily job flags it.
        waitsFor: b.event?.reviewFlaggedAt ? null : "not_flagged_for_review",
      }),
    );
  }

  const waiting: WaitingPayout[] = [];
  for (const p of await prisma.payout.findMany({
    where: { status: "pending", payoutAmount: { gt: 0 } },
    orderBy: { createdAt: "asc" },
  })) {
    waiting.push({
      payoutId: p.id,
      providerId: p.providerId,
      sourceType: p.sourceType,
      currency: p.currency,
      amount: p.payoutAmount.toFixed(2),
      waitsFor: (await Eligibility.of(p, now)).delay,
    });
  }

  const due = bookings.filter((b) => !b.waitsFor);
  const doubtful = (b: HistoricalBooking) =>
    b.flags.some((f) => NEEDS_A_PERSON.includes(f));
  const part = (rows: HistoricalBooking[]) => ({
    bookings: rows.length,
    byKindAndCurrency: sum(
      rows,
      (b) => `${b.kind} ${b.currency}`,
      (b) => b.total,
    ),
  });
  const payees = due.flatMap((b) =>
    b.payees.map((p) => ({ ...p, currency: b.currency })),
  );
  return {
    asOf: now.toISOString(),
    summary: {
      bookings: bookings.length,
      dueNow: due.length,
      confirmed: part(due.filter((b) => !doubtful(b))),
      needsInvestigation: part(due.filter(doubtful)),
      dueNowByCurrency: sum(
        due,
        (b) => b.currency,
        (b) => b.total,
      ),
      dueNowByProvider: sum(
        payees,
        (p) => `${p.providerId} ${p.currency}`,
        (p) => p.amount,
      ),
      investorsByCurrency: sum(
        payees.filter((p) => p.sourceType === "investor_revenue_share"),
        (p) => p.currency,
        (p) => p.amount,
      ),
      flags: due
        .flatMap((b) => b.flags)
        .reduce<Partial<Record<Flag, number>>>(
          (all, f) => ({ ...all, [f]: (all[f] ?? 0) + 1 }),
          {},
        ),
      payoutsWaitingAlready: waiting.length,
      payoutsSentNextSweep: sum(
        waiting.filter((p) => !p.waitsFor),
        (p) => p.currency,
        (p) => p.amount,
      ),
      // The most that could leave: due now, and every payout already waiting.
      exposureByCurrency: sum(
        [
          ...due.map((b) => ({ currency: b.currency, amount: b.total })),
          ...waiting,
        ],
        (p) => p.currency,
        (p) => p.amount,
      ),
    },
    history: await reportHistory(prisma),
    bookings,
    waiting,
  };
}

const LOCAL = ["localhost", "127.0.0.1"];

/** The Owner allows only a read-only login on a database that isn't local. */
export function assertLogin(hostname: string, canWrite: boolean) {
  if (canWrite && !LOCAL.includes(hostname)) {
    throw new Error(
      "Refusing to run: this login can write. Use a read-only database account.",
    );
  }
}

async function main() {
  const args = process.argv.slice(2);
  const target = checkTarget(args);
  // Before anything opens a connection or reads a key.
  const url = new URL(process.env.DATABASE_URL!);
  url.searchParams.set("options", "-c default_transaction_read_only=on");
  process.env.DATABASE_URL = url.toString();
  process.env.STRIPE_SECRET_KEY = "none";
  const { prisma } = await import("../src/utils/prisma");
  try {
    const [{ on }] = await prisma.$queryRaw<{ on: string }[]>`
      SELECT current_setting('transaction_read_only') AS on`;
    if (on !== "on") {
      throw new Error("Refusing to run: this connection isn't read-only.");
    }
    const [{ can }] = await prisma.$queryRaw<{ can: boolean }[]>`
      SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)
          OR EXISTS (
            SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'p')
               AND n.nspname NOT IN ('pg_catalog', 'information_schema')
               AND has_table_privilege(c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE')
          ) AS can`;
    assertLogin(url.hostname, can);
    const report = await reportHistoricalPayouts();
    if (args.includes("--json")) {
      console.log(JSON.stringify({ target, ...report }, null, 2));
      return;
    }
    console.log(`Database: ${target.host}/${target.database}`);
    console.log(JSON.stringify(report.summary, null, 2));
    console.log(JSON.stringify(report.history, null, 2));
    for (const b of report.bookings) {
      console.log(
        `${b.kind} ${b.bookingId} ended ${b.endedAt.slice(0, 10)}: ${b.currency} ${b.total} of ${b.received} received${b.waitsFor ? `, waits: ${b.waitsFor}` : ""}${b.flags.length ? ` [${b.flags.join(", ")}]` : ""}`,
      );
    }
    console.log("\nNothing was changed.");
  } finally {
    await prisma.$disconnect();
  }
}

if (typeof require !== "undefined" && require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
