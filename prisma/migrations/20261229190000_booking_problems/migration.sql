-- Problems customers report on event, venue and package bookings (api#1000).
-- One that is open holds the booking's payouts. Only adds a table.

CREATE TYPE "BookingProblemStatus" AS ENUM ('open', 'upheld', 'dismissed');

CREATE TABLE "booking_problems" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "reporterId" TEXT NOT NULL,
    "details" TEXT NOT NULL,
    "status" "BookingProblemStatus" NOT NULL DEFAULT 'open',
    "decision" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "booking_problems_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "booking_problems_decided" CHECK (
      ("status" = 'open' AND num_nonnulls("decision", "decidedById", "decidedAt") = 0)
      OR ("status" <> 'open' AND num_nonnulls("decision", "decidedById", "decidedAt") = 3))
);

CREATE INDEX "booking_problems_bookingId_createdAt_idx"
  ON "booking_problems"("bookingId", "createdAt");
CREATE INDEX "booking_problems_status_createdAt_idx"
  ON "booking_problems"("status", "createdAt");
CREATE UNIQUE INDEX "booking_problems_one_open"
  ON "booking_problems"("bookingId") WHERE "status" = 'open';

ALTER TABLE "booking_problems"
  ADD CONSTRAINT "booking_problems_bookingId_fkey"
  FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
