-- api#634: every booking gets a door ticket code when it is inserted, whatever
-- path creates it. Before this, bookings made through BookingRepo.createWithIds
-- (match requests, legacy matches) had none, so they could never be scanned in.
-- Same shape as the codes the app already writes (BKG- + 10 hex), from
-- gen_random_uuid (built in since PostgreSQL 13). Rows that already have a
-- code keep it; existing rows without one are left to
-- `pnpm bookings:backfill-tickets`, run by a person, not by this migration.
ALTER TABLE "bookings"
  ALTER COLUMN "ticketCode"
  SET DEFAULT ('BKG-'::text || upper(substr(replace((gen_random_uuid())::text, '-'::text, ''::text), 1, 10)));
