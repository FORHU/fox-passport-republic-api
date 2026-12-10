import "dotenv/config";
import { Prisma, PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { currencyForCountry } from "../../src/utils/currency";

/**
 * Sets gear and service listings left on the old `USD` default to their
 * country's currency (api#668, audit INT-04).
 *
 * Every payment is charged in the currency of the listing's country
 * (`currencyForCountry`). Listings built on the web sent no currency and got
 * `USD`, so they could not be paid (`CURRENCY_MISMATCH`). Their prices were
 * entered as pesos in the builder, so only the currency changes: no amount is
 * converted. A listing whose country really uses USD keeps it.
 *
 * Run by a person, never by a migration:
 *
 *   pnpm listings:backfill-currency                                   # dry run
 *   CURRENCY_APPLY=<database name> pnpm listings:backfill-currency    # writes
 *
 * Nothing is deleted. A dry run does the work in a transaction and rolls it
 * back. Undo for one run: the ids it lists, with
 * `UPDATE assets SET currency = 'USD' WHERE id IN (...)` (and `services`).
 */
class DryRun extends Error {}

export type CurrencyChange = {
  table: "assets" | "services";
  id: string;
  country: string | null;
  to: string;
};

/** The `USD` rows whose country is charged in another currency, and to what. */
export function currencyChanges(
  table: CurrencyChange["table"],
  rows: { id: string; country: string | null }[],
): CurrencyChange[] {
  return rows
    .map((r) => ({ table, ...r, to: currencyForCountry(r.country) }))
    .filter((c) => c.to !== "USD");
}

/** Applies the changes on both tables. Returns what it changed. */
export async function backfillListingCurrency(
  db: Prisma.TransactionClient,
): Promise<CurrencyChange[]> {
  const usd = {
    where: { currency: "USD" },
    select: { id: true, country: true },
  };
  const changes = [
    ...currencyChanges("assets", await db.asset.findMany(usd)),
    ...currencyChanges("services", await db.service.findMany(usd)),
  ];
  for (const c of changes) {
    const data = { where: { id: c.id }, data: { currency: c.to } };
    if (c.table === "assets") await db.asset.update(data);
    else await db.service.update(data);
  }
  return changes;
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const { hostname, pathname } = new URL(url);
  const database = pathname.replace(/^\//, "");
  const asked = process.env.CURRENCY_APPLY;
  if (asked && asked !== database) {
    throw new Error(
      `CURRENCY_APPLY is "${asked}", but DATABASE_URL is "${database}".`,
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
        const changed = await backfillListingCurrency(tx);
        console.log(`${changed.length} listing(s) moved off USD.`);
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
