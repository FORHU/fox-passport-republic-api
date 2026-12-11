-- Gear and services are charged in their country's currency, PHP by default
-- (api#668, audit INT-04). The USD default made a listing created without a
-- currency unpayable (CURRENCY_MISMATCH). Only the default changes: existing
-- rows are fixed by `pnpm listings:backfill-currency`, run by a person.
ALTER TABLE "assets" ALTER COLUMN "currency" SET DEFAULT 'PHP';
ALTER TABLE "services" ALTER COLUMN "currency" SET DEFAULT 'PHP';
