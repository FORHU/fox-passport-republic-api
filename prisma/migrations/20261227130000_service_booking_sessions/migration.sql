-- api#857: a service booking can reserve several separate sessions.
CREATE TABLE "service_booking_sessions" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "service_booking_sessions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "service_booking_sessions_bookingId_position_key" ON "service_booking_sessions"("bookingId", "position");

CREATE INDEX "service_booking_sessions_startAt_endAt_idx" ON "service_booking_sessions"("startAt", "endAt");

ALTER TABLE "service_booking_sessions" ADD CONSTRAINT "service_booking_sessions_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
