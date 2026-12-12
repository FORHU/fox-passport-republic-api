-- api#682 (audit DB-01): restore the three itemized-refund foreign keys.
--
-- 20260916000000 added them, two later auto-generated diffs dropped them and
-- hand-written migrations put them back, and 20260922085243 dropped them a
-- third time with nothing restoring them. The cause: the columns were plain
-- scalars in prisma/schema/money.prisma, so Prisma saw the constraints as
-- drift. The schema now declares the relations (onDelete: SetNull, as the
-- earlier restores had), so future diffs keep them.
--
-- Stops without changing anything if a refund already points at a row that
-- no longer exists. Skips a constraint that is already present, so it is safe
-- on any database whatever its history.
--
-- Down:
--   ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "refunds_assetTransactionId_fkey";
--   ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "refunds_serviceTransactionId_fkey";
--   ALTER TABLE "refunds" DROP CONSTRAINT IF EXISTS "refunds_initiatedByAdminId_fkey";

DO $$
DECLARE
  orphan_assets   integer;
  orphan_services integer;
  orphan_admins   integer;
BEGIN
  SELECT count(*) INTO orphan_assets FROM "refunds" r
   WHERE r."assetTransactionId" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "event_asset_transactions" t WHERE t."id" = r."assetTransactionId");
  SELECT count(*) INTO orphan_services FROM "refunds" r
   WHERE r."serviceTransactionId" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "event_service_transactions" t WHERE t."id" = r."serviceTransactionId");
  SELECT count(*) INTO orphan_admins FROM "refunds" r
   WHERE r."initiatedByAdminId" IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM "users" u WHERE u."id" = r."initiatedByAdminId");

  IF orphan_assets + orphan_services + orphan_admins > 0 THEN
    RAISE EXCEPTION 'refunds point at missing rows (asset lines: %, service lines: %, admins: %); fix them before this migration (api#682)',
      orphan_assets, orphan_services, orphan_admins;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'refunds_assetTransactionId_fkey') THEN
    ALTER TABLE "refunds" ADD CONSTRAINT "refunds_assetTransactionId_fkey"
      FOREIGN KEY ("assetTransactionId") REFERENCES "event_asset_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'refunds_serviceTransactionId_fkey') THEN
    ALTER TABLE "refunds" ADD CONSTRAINT "refunds_serviceTransactionId_fkey"
      FOREIGN KEY ("serviceTransactionId") REFERENCES "event_service_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'refunds_initiatedByAdminId_fkey') THEN
    ALTER TABLE "refunds" ADD CONSTRAINT "refunds_initiatedByAdminId_fkey"
      FOREIGN KEY ("initiatedByAdminId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
