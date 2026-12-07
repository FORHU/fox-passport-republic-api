-- api#537 phase 2 (replaces ADR 0012): an Investor is a Provider Foxer that
-- also funds, and an Investor can't also be a Venue Foxer or Event Foxer.
-- Prisma doesn't model CHECK constraints; it leaves these in place.

-- Every existing investor becomes a Provider too. Small: one array update on
-- investor accounts only.
UPDATE "users"
SET "roleType" = array_append("roleType", 'providerFoxer'::"RoleType")
WHERE 'investor'::"RoleType" = ANY("roleType")
  AND NOT ('providerFoxer'::"RoleType" = ANY("roleType"));

-- Rule 1, enforced for every row from now on.
ALTER TABLE "users" ADD CONSTRAINT "users_investor_is_provider"
  CHECK (
    NOT ('investor'::"RoleType" = ANY("roleType"))
    OR 'providerFoxer'::"RoleType" = ANY("roleType")
  );

-- Rule 2 (an Investor can't also be a Venue Foxer or Event Foxer) is enforced
-- in the API only for now. A CHECK constraint, even NOT VALID, is checked on
-- every UPDATE of a row, so accounts that already hold both would be unable
-- to change anything (decided 2026-12-01: they keep both until the team settles
-- them). Count them with:
--   SELECT count(*) FROM "users"
--   WHERE 'investor'::"RoleType" = ANY("roleType")
--     AND ('venueFoxer'::"RoleType" = ANY("roleType")
--          OR 'eventFoxer'::"RoleType" = ANY("roleType"));
-- Once that is 0, a later migration adds the constraint.
