import "dotenv/config";
import { Prisma, PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";

/**
 * Gives a door ticket code to existing bookings that have none (api#634).
 *
 * Since migration 20261209160000 the database fills `ticketCode` on every new
 * booking. Bookings made before it through `BookingRepo.createWithIds` (match
 * requests, legacy matches) have no code, so their Citizen has no QR and they
 * can't be checked in. This gives one, from the same column default, to every
 * booking that can still be at the door or was already settled:
 * `confirmed`, `active` and `completed`. Pending, cancelled and disputed
 * bookings are left alone; they get no code they could show.
 *
 * Run by a person, never by a migration:
 *
 *   pnpm bookings:backfill-tickets                                  # dry run
 *   TICKETS_APPLY=<database name> pnpm bookings:backfill-tickets    # writes
 *
 * Nothing is deleted and no existing code changes. A dry run does the work in
 * a transaction and rolls it back. Undo for one run: the ids it lists, with
 * `UPDATE bookings SET "ticketCode" = NULL WHERE id IN (...)`.
 */
class DryRun extends Error {}

/** Statuses whose bookings get a code: can be scanned, or already settled. */
export const TICKET_BACKFILL_STATUSES = [
  "confirmed",
  "active",
  "completed",
] as const;

/**
 * Fills missing codes on eligible bookings. Returns the ids it changed.
 * Refuses to run before migration 20261209160000: without the column default
 * `SET ... = DEFAULT` would write NULL and give no code at all.
 */
export async function backfillTicketCodes(
  db: Prisma.TransactionClient,
): Promise<{ id: string; status: string }[]> {
  const [column] = await db.$queryRaw<{ column_default: string | null }[]>`
    SELECT column_default FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'bookings' AND column_name = 'ticketCode'`;
  if (!column?.column_default?.includes("gen_random_uuid")) {
    throw new Error(
      "bookings.ticketCode has no default yet: deploy migration 20261209160000_booking_ticket_code_default first.",
    );
  }
  return db.$queryRaw<{ id: string; status: string }[]>`
    UPDATE "bookings"
    SET "ticketCode" = DEFAULT
    WHERE "ticketCode" IS NULL
      AND "status"::text IN (${Prisma.join([...TICKET_BACKFILL_STATUSES])})
    RETURNING "id", "status"::text AS "status"`;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const { hostname, pathname } = new URL(url);
  const database = pathname.replace(/^\//, "");
  const asked = process.env.TICKETS_APPLY;
  if (asked && asked !== database) {
    throw new Error(
      `TICKETS_APPLY is "${asked}", but DATABASE_URL is "${database}".`,
    );
  }
  console.log(
    `${asked ? "Applying to" : "Dry run on"} "${database}" at ${hostname}`,
  );

  const prisma = new PrismaClient({
    adapter: new PrismaPg(new Pool({ connectionString: url })),
  });
  try {
    await prisma.$transaction(
      async (tx) => {
        const changed = await backfillTicketCodes(tx);
        console.log(`${changed.length} booking(s) given a ticket code.`);
        if (changed.length > 0) console.table(changed);
        if (!asked) throw new DryRun();
      },
      { maxWait: 10_000, timeout: 120_000 },
    );
    console.log("Applied.");
  } catch (e) {
    if (!(e instanceof DryRun)) throw e;
    console.log("Dry run: rolled back, nothing was written.");
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
