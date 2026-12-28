-- api#917: Event Coordinators are Providers with the event_coordinators
-- specialty (api#527/#564). Keep the application kind distinct from the
-- account role, and preserve old Organizer applications and their data.

CREATE TYPE "RoleApplicationType" AS ENUM (
  'venueFoxer', 'eventFoxer', 'investor', 'eventCoordinator', 'providerFoxer'
);

-- Historical applications remain readable and reviewable under their new
-- application kind. Their organizer_applications row is not renamed or lost.
ALTER TABLE "role_requests"
  ALTER COLUMN "roleType" TYPE "RoleApplicationType"
  USING (
    CASE "roleType"::TEXT
      WHEN 'organizer' THEN 'eventCoordinator'
      ELSE "roleType"::TEXT
    END
  )::"RoleApplicationType";

-- Convert both data-bearing RoleType columns to text before replacing the
-- PostgreSQL enum, which has no DROP VALUE operation.
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_investor_is_provider";
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_investor_not_owner";
ALTER TABLE "users" ALTER COLUMN "roleType" DROP DEFAULT;
ALTER TABLE "users"
  ALTER COLUMN "roleType" TYPE TEXT[]
  USING "roleType"::TEXT[];
ALTER TABLE "foxer_specializations"
  ALTER COLUMN "roleType" TYPE TEXT
  USING "roleType"::TEXT;

-- Retain every legacy Coordinator account as a Provider and preserve its
-- existing coordinator/event-category specializations under that role.
UPDATE "users"
SET "roleType" = array_append("roleType", 'providerFoxer')
WHERE 'organizer' = ANY("roleType")
  AND NOT ('providerFoxer' = ANY("roleType"));
UPDATE "users"
SET "roleType" = array_remove("roleType", 'organizer')
WHERE 'organizer' = ANY("roleType");
-- A Provider may already have a category also declared by an Organizer
-- application. Keep the existing Provider row (including its source) before
-- re-tagging the remaining Coordinator categories, so the unique key holds.
DELETE FROM "foxer_specializations" AS retired
USING "foxer_specializations" AS provider
WHERE retired."roleType" = 'organizer'
  AND provider."roleType" = 'providerFoxer'
  AND provider."userId" = retired."userId"
  AND provider."category" = retired."category";
UPDATE "foxer_specializations"
SET "roleType" = 'providerFoxer'
WHERE "roleType" = 'organizer';

-- Recreate the account-role enum without organizer and move the data back.
ALTER TYPE "RoleType" RENAME TO "RoleType_old";
CREATE TYPE "RoleType" AS ENUM (
  'venueFoxer', 'eventFoxer', 'investor', 'providerFoxer'
);
ALTER TABLE "users"
  ALTER COLUMN "roleType" TYPE "RoleType"[]
  USING "roleType"::"RoleType"[];
ALTER TABLE "users" ALTER COLUMN "roleType" SET DEFAULT ARRAY[]::"RoleType"[];
ALTER TABLE "foxer_specializations"
  ALTER COLUMN "roleType" TYPE "RoleType"
  USING "roleType"::"RoleType";
DROP TYPE "RoleType_old";

-- Keep the existing partner-role invariants against the new enum type.
ALTER TABLE "users" ADD CONSTRAINT "users_investor_is_provider"
  CHECK (
    NOT ('investor'::"RoleType" = ANY("roleType"))
    OR 'providerFoxer'::"RoleType" = ANY("roleType")
  );
ALTER TABLE "users" ADD CONSTRAINT "users_investor_not_owner"
  CHECK (
    NOT ('investor'::"RoleType" = ANY("roleType"))
    OR NOT ('venueFoxer'::"RoleType" = ANY("roleType")
            OR 'eventFoxer'::"RoleType" = ANY("roleType"))
  );
