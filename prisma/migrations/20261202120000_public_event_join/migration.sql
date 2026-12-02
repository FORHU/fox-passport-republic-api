-- api#566: citizens join a public event. Additive.
--
-- 1. Who joined from the public list, and when. Null for everyone the citizen
--    who booked put on the list themselves.
ALTER TABLE "booking_attendees" ADD COLUMN "joinedAt" TIMESTAMP(3);

-- 2. Joining takes a place from the open spots, so a full event has 0 open
--    spots and stays public. The citizen still opens at least 1 (Joi).
ALTER TABLE "booking_public_listings"
  DROP CONSTRAINT "booking_public_listings_openSpots_check";
ALTER TABLE "booking_public_listings"
  ADD CONSTRAINT "booking_public_listings_openSpots_check" CHECK ("openSpots" >= 0);

-- Down (if it has to be undone; first make every full event private):
--   DELETE FROM "booking_public_listings" WHERE "openSpots" = 0;
--   ALTER TABLE "booking_public_listings" DROP CONSTRAINT "booking_public_listings_openSpots_check";
--   ALTER TABLE "booking_public_listings" ADD CONSTRAINT "booking_public_listings_openSpots_check" CHECK ("openSpots" > 0);
--   ALTER TABLE "booking_attendees" DROP COLUMN "joinedAt";
