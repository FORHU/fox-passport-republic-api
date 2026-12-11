-- api#683 (audit DB-02): a deleted gear listing kept its status (often
-- "available"), so lookups that list available or reserved gear still offered
-- it. Deleting now also archives it (AssetRepo.deleteAsset); this archives the
-- ones deleted before that. Data only, no schema change.
--
-- Down: not reversible by itself (the earlier status isn't kept); the rows
-- stay deleted either way.
UPDATE "assets"
SET "status" = 'archived'
WHERE "deletedAt" IS NOT NULL
  AND "status" <> 'archived';
