/**
 * Completes and pays only the past bookings the Owner approved, one at a time
 * (api#984, D14). See docs/HISTORICAL-PAYOUTS.md.
 *
 *   pnpm exec tsx tools/settle-approved-bookings.ts --approved=approved.json \
 *     --expect-host=127.0.0.1:5433 --expect-db=foxpassportrepublic_copy [--apply]
 *
 * `approved.json` is the report's --json output with only the approved
 * bookings left in `bookings`. Without --apply it only checks them. A booking
 * whose amounts, payees or state changed since the report is skipped, never
 * paid at the new amount.
 *
 * It accepts Stripe test keys only. Using it with real money needs the Owner's
 * approval and a separate reviewed change to `assertTestKey`.
 */
import { readFileSync } from "node:fs";
import { checkTarget } from "./historical-payout-target";
import {
  reportHistoricalPayouts,
  type Flag,
  type HistoricalBooking,
} from "./report-historical-payouts";

/** Never settled by this tool: a person has to look at these. */
const NEVER: Flag[] = [
  "NO_PAYMENT_FOUND",
  "SEEDED",
  "PAYS_MORE_THAN_RECEIVED",
  "PAYOUT_ALREADY_RECORDED",
];

export function assertTestKey(key = process.env.STRIPE_SECRET_KEY) {
  if (!key?.startsWith("sk_test_")) {
    throw new Error("Refusing to run without a Stripe test key (sk_test_...).");
  }
}

const shape = (b: HistoricalBooking) =>
  JSON.stringify([
    b.kind,
    b.currency,
    b.total,
    b.refunded,
    b.payees
      .map((p) => [p.providerId, p.sourceType, p.sourceId, p.amount].join())
      .sort(),
  ]);

export interface Settled {
  bookingId: string;
  result: "paid" | "ready" | "skipped" | "waiting";
  why?: string;
}

export async function settleApproved(
  approved: HistoricalBooking[],
  apply: boolean,
): Promise<Settled[]> {
  assertTestKey();
  const { prisma } = await import("../src/utils/prisma");
  const now = new Date();
  const today = new Map(
    (await reportHistoricalPayouts(now)).bookings.map((b) => [b.bookingId, b]),
  );
  const results: Settled[] = [];
  for (const wanted of approved) {
    const { bookingId } = wanted;
    const skip = (why: string) =>
      results.push({ bookingId, result: "skipped", why });
    const b = today.get(bookingId);
    today.delete(bookingId); // Listed twice is settled once.
    if (!b) {
      skip("not due any more");
      continue;
    }
    if (shape(b) !== shape(wanted)) {
      skip("its amounts changed since the report");
      continue;
    }
    if (b.waitsFor) {
      skip(b.waitsFor);
      continue;
    }
    const never = b.flags.filter((f) => NEVER.includes(f));
    if (never.length) {
      skip(never.join(", "));
      continue;
    }
    if (!apply) {
      results.push({ bookingId, result: "ready" });
      continue;
    }
    if (!(await complete(b, now))) {
      skip("changed while settling");
      continue;
    }
    const payouts = await prisma.payout.findMany({
      where: { sourceId: { in: b.payees.map((p) => p.sourceId) } },
      select: { status: true, failureReason: true },
    });
    const unsent = payouts.filter((p) => p.status !== "paid");
    results.push(
      payouts.length === b.payees.length && !unsent.length
        ? { bookingId, result: "paid" }
        : {
            bookingId,
            result: "waiting",
            why: `${payouts.length} of ${b.payees.length} payouts recorded, ${unsent.length} not sent (${unsent.map((p) => p.failureReason ?? p.status).join(", ")})`,
          },
    );
  }
  return results;
}

/** The app's own completion, limited to this booking, with all its checks. */
async function complete({ kind, bookingId }: HistoricalBooking, now: Date) {
  const only = [bookingId];
  if (kind === "asset") {
    const { default: Svc } =
      await import("../src/modules/asset-booking/asset-booking.service");
    return Svc.completeOver(now, 1, undefined, only);
  }
  if (kind === "service") {
    const { default: Svc } =
      await import("../src/modules/service-booking/service-booking.service");
    return Svc.completeOver(now, 1, undefined, only);
  }
  const { default: Svc } =
    await import("../src/modules/booking/booking.service");
  return Svc.completeUnattended(now, new Date(0), 1, only);
}

async function main() {
  const args = process.argv.slice(2);
  const target = checkTarget(args);
  assertTestKey();
  const file = args.find((a) => a.startsWith("--approved="))?.slice(11);
  if (!file) throw new Error("Pass --approved=<file>.");
  const approved = JSON.parse(readFileSync(file, "utf8")) as {
    target: { host: string; database: string };
    bookings: HistoricalBooking[];
  };
  if (
    approved.target.host !== target.host ||
    approved.target.database !== target.database
  ) {
    throw new Error("The approved list was made from another database.");
  }
  const apply = args.includes("--apply");
  for (const r of await settleApproved(approved.bookings, apply)) {
    console.log(`${r.bookingId}: ${r.result}${r.why ? ` (${r.why})` : ""}`);
  }
  if (!apply) console.log("\nOnly checked. Nothing was changed.");
}

if (typeof require !== "undefined" && require.main === module) {
  main()
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    })
    .finally(() => process.exit());
}
