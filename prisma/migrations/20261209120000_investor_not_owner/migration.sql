-- api#628 (api#537 phase 2, ADR 0013 rule 2): an Investor can't also be a
-- Venue Foxer or Event Foxer. 20261201110000_investor_is_provider left this to
-- the API until no account mixed them. The only ones that did were seed
-- accounts (admin@example.com and partner@example.com, audited 2026-12-09 on
-- local and dev); the seeders no longer give them `investor`.
-- Prisma doesn't model CHECK constraints; it leaves this one in place.

-- Settle any account that still mixes them: it keeps its Venue/Event Foxer
-- roles and loses `investor`. Small: one array update on those accounts only.
UPDATE "users"
SET "roleType" = array_remove("roleType", 'investor'::"RoleType")
WHERE 'investor'::"RoleType" = ANY("roleType")
  AND ('venueFoxer'::"RoleType" = ANY("roleType")
       OR 'eventFoxer'::"RoleType" = ANY("roleType"));

-- Rule 2, enforced for every row from now on.
ALTER TABLE "users" ADD CONSTRAINT "users_investor_not_owner"
  CHECK (
    NOT ('investor'::"RoleType" = ANY("roleType"))
    OR NOT ('venueFoxer'::"RoleType" = ANY("roleType")
            OR 'eventFoxer'::"RoleType" = ANY("roleType"))
  );
