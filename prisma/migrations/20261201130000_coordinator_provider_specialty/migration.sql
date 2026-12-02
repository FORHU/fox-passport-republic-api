-- api#527 step 1: Event Coordinator becomes a Provider Foxer with the
-- event_coordinators specialty. Step 2 (later, once the new mobile build is
-- out) removes `organizer` from RoleType.

-- AlterTable
ALTER TABLE "provider_foxer_applications" ADD COLUMN     "backgroundClearanceFileId" TEXT;

-- AddForeignKey
ALTER TABLE "provider_foxer_applications" ADD CONSTRAINT "provider_foxer_applications_backgroundClearanceFileId_fkey" FOREIGN KEY ("backgroundClearanceFileId") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Every existing Event Coordinator becomes a Provider. They keep `organizer`
-- for now, so app versions that still read it keep working; it grants nothing
-- (ADR 0005). Accounts, Appointments and history are untouched.
UPDATE "users"
SET "roleType" = array_append("roleType", 'providerFoxer'::"RoleType")
WHERE 'organizer'::"RoleType" = ANY("roleType")
  AND NOT ('providerFoxer'::"RoleType" = ANY("roleType"));

-- ...with the event_coordinators specialty, which is what Appointments now
-- check. The specialty already exists in the catalog (event_staff group).
INSERT INTO "foxer_specializations" ("id", "userId", "roleType", "category", "source", "createdAt")
SELECT gen_random_uuid()::text, u."id", 'providerFoxer'::"RoleType", 'event_coordinators', 'declared', CURRENT_TIMESTAMP
FROM "users" u
WHERE 'organizer'::"RoleType" = ANY(u."roleType")
ON CONFLICT ("userId", "roleType", "category") DO NOTHING;
