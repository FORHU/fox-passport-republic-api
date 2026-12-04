-- api#614: the legacy `organizer` role ends. Every account that still holds it
-- becomes a Provider Foxer with the event_coordinators specialty (api#527),
-- and loses `organizer`. Data only: the enum value stays until the web and
-- mobile apps stop sending it (ADR 0008 pattern).
--
-- Authorization is unchanged: the specialty alone never lets anyone take new
-- Event Coordinator work without an approved application and a valid
-- clearance (api#608). Applications, Appointments, XP and history are not
-- touched. Every statement is conditional, so running it again changes
-- nothing.

-- 1. Holders are Providers.
UPDATE "users"
SET "roleType" = array_append("roleType", 'providerFoxer'::"RoleType")
WHERE 'organizer'::"RoleType" = ANY("roleType")
  AND NOT ('providerFoxer'::"RoleType" = ANY("roleType"));

-- 2. ...with the event_coordinators specialty.
INSERT INTO "foxer_specializations" ("id", "userId", "roleType", "category", "source", "createdAt")
SELECT gen_random_uuid()::text, u."id", 'providerFoxer'::"RoleType", 'event_coordinators', 'declared', CURRENT_TIMESTAMP
FROM "users" u
WHERE 'organizer'::"RoleType" = ANY(u."roleType")
ON CONFLICT ("userId", "roleType", "category") DO NOTHING;

-- 3. The role itself. Categories declared under `organizer` (the event and
-- venue kinds a Coordinator takes, read by coordinator search) keep that tag:
-- they aren't Provider services. They are re-tagged when the enum value goes.
UPDATE "users"
SET "roleType" = array_remove("roleType", 'organizer'::"RoleType")
WHERE 'organizer'::"RoleType" = ANY("roleType");
