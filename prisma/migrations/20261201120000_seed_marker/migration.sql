-- api#524: a seed marker on users and seeded records.
--
-- Seeded activity never earns Tokens or stamps and never moves milestones,
-- achievements, leaderboards or analytics (src/utils/seed-activity.ts).
-- Nothing is deleted: seed data stays for demos and tests.
--
-- Existing records are marked only where verified. On foxpassport_dev
-- (2026-11-26) the `seed-` id prefix marked seeded venues, packages (event
-- templates), events and bookings; records the app creates get a UUID, so a
-- real record never carries it. Users have no such prefix: they are marked by
-- the seeders and, for existing accounts, by `pnpm seed:mark-users` once a
-- person has checked its list. This migration marks no user.
--
-- Down:
--   ALTER TABLE "bookings"        DROP COLUMN "isSeed";
--   ALTER TABLE "events"          DROP COLUMN "isSeed";
--   ALTER TABLE "event_templates" DROP COLUMN "isSeed";
--   ALTER TABLE "venues"          DROP COLUMN "isSeed";
--   ALTER TABLE "users"           DROP COLUMN "isSeed";

-- A constant default adds the column without rewriting the table.
ALTER TABLE "users"           ADD COLUMN "isSeed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "venues"          ADD COLUMN "isSeed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "event_templates" ADD COLUMN "isSeed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "events"          ADD COLUMN "isSeed" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "bookings"        ADD COLUMN "isSeed" BOOLEAN NOT NULL DEFAULT false;

UPDATE "venues"          SET "isSeed" = true WHERE "id" LIKE 'seed-%';
UPDATE "event_templates" SET "isSeed" = true WHERE "id" LIKE 'seed-%';
UPDATE "events"          SET "isSeed" = true WHERE "id" LIKE 'seed-%';
UPDATE "bookings"        SET "isSeed" = true WHERE "id" LIKE 'seed-%';
