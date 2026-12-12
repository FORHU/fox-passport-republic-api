-- Each checked-in guest gets their own passport stamp (api#571), so a booking
-- can have several. Additive: no stamp is changed or removed. Hand-written;
-- review before applying to a shared database.
--
-- Down (only while no guest stamp exists):
--   DROP INDEX "passport_stamps_attendeeId_key";
--   DROP INDEX "passport_stamps_bookingId_idx";
--   ALTER TABLE "passport_stamps" DROP CONSTRAINT "passport_stamps_attendeeId_fkey";
--   ALTER TABLE "passport_stamps" DROP COLUMN "attendeeId", DROP COLUMN "forGuest";
--   CREATE UNIQUE INDEX "passport_stamps_bookingId_key" ON "passport_stamps"("bookingId");

ALTER TABLE "passport_stamps"
  ADD COLUMN "attendeeId" TEXT,
  ADD COLUMN "forGuest" BOOLEAN NOT NULL DEFAULT false;

DROP INDEX "passport_stamps_bookingId_key";
CREATE INDEX "passport_stamps_bookingId_idx" ON "passport_stamps"("bookingId");
CREATE UNIQUE INDEX "passport_stamps_attendeeId_key" ON "passport_stamps"("attendeeId");

ALTER TABLE "passport_stamps"
  ADD CONSTRAINT "passport_stamps_attendeeId_fkey"
  FOREIGN KEY ("attendeeId") REFERENCES "booking_attendees"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
