/**
 * One-off: frees the dates still held by bookings that were cancelled before
 * api#545, when cancelling a paid booking left its venue, gear and service
 * lines as they were. Calendars follow the lines' status, so those dates
 * stayed taken.
 *
 * A line is stuck when its booking is `cancelled` but the line still has a
 * reserving status (`pending_provider_confirmation`, `pending`, `approved`).
 * Freeing it sets the line to `cancelled`, as cancelling does now. No money
 * moves: payouts are made only when a booking completes, which a cancelled
 * one never did.
 *
 * Usage:
 *   pnpm exec tsx tools/free-stuck-cancelled-dates.ts            (dry run: writes nothing)
 *   pnpm exec tsx tools/free-stuck-cancelled-dates.ts --apply    (writes)
 *
 * Safe to re-run: a freed line no longer matches.
 */

import { prisma } from "../src/utils/prisma";
import { bookingCache } from "../src/utils/cache-namespaces";
import { RESERVING_TRANSACTION_STATUSES } from "../src/modules/availability/availability.types";

const APPLY = process.argv.includes("--apply");

const stuck = {
  status: { in: [...RESERVING_TRANSACTION_STATUSES] },
  booking: { is: { status: "cancelled" as const } },
};

async function main() {
  const [venues, assets, services] = await Promise.all([
    prisma.eventVenueTransaction.count({ where: stuck }),
    prisma.eventAssetTransaction.count({ where: stuck }),
    prisma.eventServiceTransaction.count({ where: stuck }),
  ]);
  const bookings = await prisma.booking.count({
    where: {
      status: "cancelled",
      OR: [
        { venueTransactions: { some: { status: stuck.status } } },
        { assetTransactions: { some: { status: stuck.status } } },
        { serviceTransactions: { some: { status: stuck.status } } },
      ],
    },
  });

  console.log(
    `Cancelled bookings still holding dates: ${bookings}\n` +
      `  venue lines:   ${venues}\n` +
      `  gear lines:    ${assets}\n` +
      `  service lines: ${services}`,
  );

  if (!APPLY) {
    console.log("\nDry run: nothing written. Run with --apply to free them.");
    return;
  }

  const data = { status: "cancelled" as const };
  const freed = await prisma.$transaction([
    prisma.eventAssetTransaction.updateMany({ where: stuck, data }),
    prisma.eventServiceTransaction.updateMany({ where: stuck, data }),
    prisma.eventVenueTransaction.updateMany({ where: stuck, data }),
  ]);
  await bookingCache.invalidateAll();
  console.log(`\nFreed ${freed.reduce((n, r) => n + r.count, 0)} lines.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
