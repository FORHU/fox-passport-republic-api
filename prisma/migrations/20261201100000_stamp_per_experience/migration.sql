-- A passport stamp belongs to an experience at a Venue or a Place (api#522,
-- epic api#517): one per Citizen per event, with a snapshot of where it was.
-- Hand-written; review before applying to a shared database. Additive first,
-- then backfill, then constraints. Nothing is deleted: if a check below
-- fails, the migration stops and says what to fix by hand.
--
-- Down (if it has to be undone):
--   ALTER TABLE "passport_stamps" DROP CONSTRAINT "passport_stamps_one_location_check";
--   DROP INDEX "passport_stamps_passportId_eventId_key";
--   DROP INDEX "passport_stamps_eventId_idx";
--   DROP INDEX "passport_stamps_placeId_idx";
--   ALTER TABLE "passport_stamps" DROP CONSTRAINT "passport_stamps_eventId_fkey";
--   ALTER TABLE "passport_stamps" DROP CONSTRAINT "passport_stamps_placeId_fkey";
--   ALTER TABLE "passport_stamps" DROP COLUMN "eventId", DROP COLUMN "placeId",
--     DROP COLUMN "locationType", DROP COLUMN "locationName", DROP COLUMN "locationCity";
--   DROP TYPE "StampLocationType";

-- 1. New columns, nullable for now.
CREATE TYPE "StampLocationType" AS ENUM ('venue', 'place');

ALTER TABLE "passport_stamps"
  ADD COLUMN "eventId" TEXT,
  ADD COLUMN "placeId" TEXT,
  ADD COLUMN "locationType" "StampLocationType",
  ADD COLUMN "locationName" TEXT,
  ADD COLUMN "locationCity" TEXT;

-- 2. Backfill. The event is the stamp's own booking's event. A stamp with no
--    venue takes its event's Place, if it has one. The snapshot is the Venue
--    or Place as it is now (the closest record of what was attended).
UPDATE "passport_stamps" s
SET "eventId" = b."eventId"
FROM "bookings" b
WHERE b."id" = s."bookingId";

UPDATE "passport_stamps" s
SET "placeId" = e."placeId"
FROM "events" e
WHERE s."venueId" IS NULL AND e."id" = s."eventId" AND e."placeId" IS NOT NULL;

UPDATE "passport_stamps" s
SET "locationType" = 'venue', "locationName" = v."name", "locationCity" = v."city"
FROM "venues" v
WHERE v."id" = s."venueId";

UPDATE "passport_stamps" s
SET "locationType" = 'place', "locationName" = p."name", "locationCity" = p."city"
FROM "places" p
WHERE s."venueId" IS NULL AND p."id" = s."placeId";

-- 3. Stop, without changing anything, if a stamp has no location or if one
--    Citizen holds two stamps for one event. Each needs a person's decision;
--    a stamp is never deleted by a migration.
DO $$
DECLARE
  unplaced integer;
  doubled integer;
BEGIN
  SELECT count(*) INTO unplaced FROM "passport_stamps"
  WHERE "eventId" IS NULL OR "locationType" IS NULL;
  IF unplaced > 0 THEN
    RAISE EXCEPTION 'api#522: % passport stamp(s) have no Venue or Place. Give each its venue or its event a Place by hand, then deploy again.', unplaced;
  END IF;

  SELECT count(*) INTO doubled FROM (
    SELECT 1 FROM "passport_stamps"
    GROUP BY "passportId", "eventId" HAVING count(*) > 1
  ) d;
  IF doubled > 0 THEN
    RAISE EXCEPTION 'api#522: % Citizen/event pair(s) have more than one stamp. List them with: SELECT "passportId", "eventId", count(*) FROM passport_stamps GROUP BY 1, 2 HAVING count(*) > 1; decide which stays, then deploy again.', doubled;
  END IF;
END $$;

-- 4. Constraints.
ALTER TABLE "passport_stamps"
  ALTER COLUMN "eventId" SET NOT NULL,
  ALTER COLUMN "locationType" SET NOT NULL,
  ALTER COLUMN "locationName" SET NOT NULL,
  ALTER COLUMN "locationCity" SET NOT NULL;

ALTER TABLE "passport_stamps" ADD CONSTRAINT "passport_stamps_one_location_check" CHECK (
  ("locationType" = 'venue' AND "venueId" IS NOT NULL AND "placeId" IS NULL)
  OR ("locationType" = 'place' AND "placeId" IS NOT NULL AND "venueId" IS NULL)
);

CREATE UNIQUE INDEX "passport_stamps_passportId_eventId_key" ON "passport_stamps"("passportId", "eventId");
CREATE INDEX "passport_stamps_eventId_idx" ON "passport_stamps"("eventId");
CREATE INDEX "passport_stamps_placeId_idx" ON "passport_stamps"("placeId");

ALTER TABLE "passport_stamps" ADD CONSTRAINT "passport_stamps_eventId_fkey"
  FOREIGN KEY ("eventId") REFERENCES "events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "passport_stamps" ADD CONSTRAINT "passport_stamps_placeId_fkey"
  FOREIGN KEY ("placeId") REFERENCES "places"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
