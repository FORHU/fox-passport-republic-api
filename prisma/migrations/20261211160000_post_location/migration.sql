-- The city a poster picked for a reel with no linked venue or event (api#646).
ALTER TABLE "feed_posts" ADD COLUMN "locationCity" TEXT,
ADD COLUMN "locationProvince" TEXT,
ADD COLUMN "locationCountry" TEXT;
