-- api#547: a citizen's choice to make a booked event public, and what people
-- would see. A new table only: no row means private, so every booking stays
-- private. Its own table because many responses include the whole event or
-- booking. Additive; nothing existing is read or changed.
--
-- Down (if it has to be undone):
--   DROP TABLE "booking_public_listings";

CREATE TABLE "booking_public_listings" (
  "bookingId" TEXT NOT NULL,
  "name" VARCHAR(100) NOT NULL,
  "description" VARCHAR(1000) NOT NULL,
  "openSpots" INTEGER NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "booking_public_listings_pkey" PRIMARY KEY ("bookingId"),
  CONSTRAINT "booking_public_listings_openSpots_check" CHECK ("openSpots" > 0)
);

ALTER TABLE "booking_public_listings"
  ADD CONSTRAINT "booking_public_listings_bookingId_fkey"
  FOREIGN KEY ("bookingId") REFERENCES "bookings"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
