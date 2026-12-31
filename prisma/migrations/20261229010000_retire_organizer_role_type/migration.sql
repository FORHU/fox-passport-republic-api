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

-- Convert the account roles to text before replacing the PostgreSQL enum,
-- which has no DROP VALUE operation.
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_investor_is_provider";
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_investor_not_owner";
ALTER TABLE "users" ALTER COLUMN "roleType" DROP DEFAULT;
ALTER TABLE "users"
  ALTER COLUMN "roleType" TYPE TEXT[]
  USING "roleType"::TEXT[];

-- A Coordinator's event and venue kinds keep a tag of their own, now named
-- after the application they come from. Under providerFoxer they would show,
-- and could be removed, as services the Provider offers.
ALTER TABLE "foxer_specializations"
  ALTER COLUMN "roleType" TYPE "RoleApplicationType"
  USING (
    CASE "roleType"::TEXT
      WHEN 'organizer' THEN 'eventCoordinator'
      ELSE "roleType"::TEXT
    END
  )::"RoleApplicationType";

-- Earlier migrations (api#527, api#614) already moved every holder. Anyone
-- given the role since becomes a Provider with the specialty, the same way.
INSERT INTO "foxer_specializations" ("id", "userId", "roleType", "category", "source", "createdAt")
SELECT gen_random_uuid()::text, u."id", 'providerFoxer'::"RoleApplicationType", 'event_coordinators', 'declared', CURRENT_TIMESTAMP
FROM "users" u
WHERE 'organizer' = ANY(u."roleType")
ON CONFLICT ("userId", "roleType", "category") DO NOTHING;
UPDATE "users"
SET "roleType" = array_append("roleType", 'providerFoxer')
WHERE 'organizer' = ANY("roleType")
  AND NOT ('providerFoxer' = ANY("roleType"));
UPDATE "users"
SET "roleType" = array_remove("roleType", 'organizer')
WHERE 'organizer' = ANY("roleType");

-- Recreate the account-role enum without organizer and move the data back.
ALTER TYPE "RoleType" RENAME TO "RoleType_old";
CREATE TYPE "RoleType" AS ENUM (
  'venueFoxer', 'eventFoxer', 'investor', 'providerFoxer'
);
ALTER TABLE "users"
  ALTER COLUMN "roleType" TYPE "RoleType"[]
  USING "roleType"::"RoleType"[];
ALTER TABLE "users" ALTER COLUMN "roleType" SET DEFAULT ARRAY[]::"RoleType"[];
-- Agreements (api#942) name a role too. None is ever made for organizer, so
-- one found here stops the migration instead of being changed. A type change
-- fires no row trigger, so signed records keep their protection and content.
ALTER TABLE "agreement_templates"
  ALTER COLUMN "role" TYPE "RoleType" USING "role"::TEXT::"RoleType";
ALTER TABLE "agreements"
  ALTER COLUMN "role" TYPE "RoleType" USING "role"::TEXT::"RoleType";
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
