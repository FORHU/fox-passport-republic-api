ALTER TABLE "event_template_assets"
  ADD COLUMN "supplierWithdrawnAt" TIMESTAMP(3);
ALTER TABLE "event_template_services"
  ADD COLUMN "supplierWithdrawnAt" TIMESTAMP(3);
ALTER TABLE "event_template_venues"
  ADD COLUMN "supplierWithdrawnAt" TIMESTAMP(3);

-- Backfill only rows positively identified by a D5 audit event. An ordinary
-- decline also uses matchRequestStatus='declined' and must stay retryable.
WITH exits AS (
  SELECT DISTINCT ON ("metadata" ->> 'lineId')
    "metadata" ->> 'lineId' AS "lineId",
    "createdAt" AS "leftAt"
  FROM "audit_logs"
  WHERE "action" = 'package.supplier.left'
    AND "metadata" ->> 'lineId' IS NOT NULL
  ORDER BY "metadata" ->> 'lineId', "createdAt" ASC
)
UPDATE "event_template_assets" AS line
SET "supplierWithdrawnAt" = exits."leftAt"
FROM exits
WHERE line."id" = exits."lineId"
  AND line."matchRequestStatus" = 'declined';

WITH exits AS (
  SELECT DISTINCT ON ("metadata" ->> 'lineId')
    "metadata" ->> 'lineId' AS "lineId",
    "createdAt" AS "leftAt"
  FROM "audit_logs"
  WHERE "action" = 'package.supplier.left'
    AND "metadata" ->> 'lineId' IS NOT NULL
  ORDER BY "metadata" ->> 'lineId', "createdAt" ASC
)
UPDATE "event_template_services" AS line
SET "supplierWithdrawnAt" = exits."leftAt"
FROM exits
WHERE line."id" = exits."lineId"
  AND line."matchRequestStatus" = 'declined';

WITH exits AS (
  SELECT DISTINCT ON ("metadata" ->> 'lineId')
    "metadata" ->> 'lineId' AS "lineId",
    "createdAt" AS "leftAt"
  FROM "audit_logs"
  WHERE "action" = 'package.supplier.left'
    AND "metadata" ->> 'lineId' IS NOT NULL
  ORDER BY "metadata" ->> 'lineId', "createdAt" ASC
)
UPDATE "event_template_venues" AS line
SET "supplierWithdrawnAt" = exits."leftAt"
FROM exits
WHERE line."id" = exits."lineId"
  AND line."matchRequestStatus" = 'declined';
