-- One group chat per booked event (api#645).
ALTER TABLE "conversations" ADD COLUMN "bookingId" TEXT;

CREATE UNIQUE INDEX "conversations_bookingId_key" ON "conversations"("bookingId");

ALTER TABLE "conversations" ADD CONSTRAINT "conversations_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
