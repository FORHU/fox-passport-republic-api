-- Milestones for Venues and Places (api#523, decision E20.4).
--
-- 1. "Private places visited": distinct Places with a stamp. Same tier counts
--    as the other milestones (1, 5, 10, 25, 50). The Token amounts start at 0,
--    like Big Spender's, until an admin sets them: no amount was decided.
INSERT INTO "milestones" ("id", "key", "name", "description", "counter", "counts", "active", "sortOrder", "updatedAt")
VALUES ('ms-private-places', 'private_places', 'Private places visited', 'Distinct private Places with a stamp', 'places', 'attended', true, 7, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "milestone_tiers" ("id", "milestoneId", "tier", "target", "tokens", "updatedAt")
SELECT 'mst-private_places-' || t."tier", m."id", t."tier", t."target", 0, CURRENT_TIMESTAMP
FROM "milestones" m
CROSS JOIN (VALUES (1, 1), (2, 5), (3, 10), (4, 25), (5, 50)) AS t("tier", "target")
WHERE m."key" = 'private_places'
ON CONFLICT ("milestoneId", "tier") DO NOTHING;

-- 2. Venues visited counts commercial Venues only, so say so; cities now count
--    Venue and Place stamps. Only the seeded wording changes: an admin's own
--    edit is kept.
UPDATE "milestones"
SET "name" = 'Commercial venues visited', "description" = 'Distinct Venues with a stamp; Places count separately', "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'venues' AND "name" = 'Venues visited' AND "description" = 'Distinct venues with a stamp';

UPDATE "milestones"
SET "description" = 'Distinct cities with a stamp, at a Venue or a Place', "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'cities' AND "description" = 'Distinct cities with a stamp';

-- Down: DELETE FROM "milestone_tiers" WHERE "id" LIKE 'mst-private_places-%';
--       DELETE FROM "milestones" WHERE "key" = 'private_places';
--       (restore the two descriptions by hand if wanted; the 'places' enum
--       value stays, PostgreSQL can't drop one).
