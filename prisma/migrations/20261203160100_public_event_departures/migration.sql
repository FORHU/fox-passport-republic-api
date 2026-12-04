-- api#601: who left a public event on their own, for the host's "Left" count.
-- A new table only; nothing else changes.
-- Down: DROP TABLE "public_event_departures";
CREATE TABLE "public_event_departures" (
  "id" TEXT NOT NULL,
  "bookingId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "leftAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "afterTurnedPrivate" BOOLEAN NOT NULL DEFAULT false,
  CONSTRAINT "public_event_departures_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "public_event_departures_bookingId_idx" ON "public_event_departures"("bookingId");
ALTER TABLE "public_event_departures"
  ADD CONSTRAINT "public_event_departures_bookingId_fkey"
  FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public_event_departures"
  ADD CONSTRAINT "public_event_departures_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
