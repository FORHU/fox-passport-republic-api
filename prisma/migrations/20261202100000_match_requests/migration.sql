-- Match requests (api#525, epic api#517): a request is agreed before any
-- Event, Booking or payment exists. Additive only: two new tables and two
-- enums; nothing existing changes.
--
-- Down (if it has to be undone):
--   DROP TABLE "match_request_history";
--   DROP TABLE "match_requests";
--   DROP TYPE "MatchRequestState";
--   DROP TYPE "MatchRequestKind";
-- CreateEnum
CREATE TYPE "MatchRequestKind" AS ENUM ('package', 'venue', 'own_idea');

-- CreateEnum
CREATE TYPE "MatchRequestState" AS ENUM ('awaiting_mayor', 'awaiting_foxer', 'awaiting_quote', 'quoted', 'accepted', 'paid', 'declined', 'expired', 'cancelled');

-- CreateTable
CREATE TABLE "match_requests" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "foxerId" TEXT NOT NULL,
    "kind" "MatchRequestKind" NOT NULL,
    "templateId" TEXT,
    "venueId" TEXT,
    "placeId" TEXT,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3) NOT NULL,
    "guestCount" INTEGER NOT NULL,
    "note" TEXT,
    "state" "MatchRequestState" NOT NULL,
    "mayorId" TEXT,
    "mayorDeadline" TIMESTAMP(3),
    "mayorRemindedAt" TIMESTAMP(3),
    "declineReason" TEXT,
    "eventId" TEXT,
    "bookingId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "match_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "match_request_history" (
    "id" TEXT NOT NULL,
    "matchRequestId" TEXT NOT NULL,
    "fromState" "MatchRequestState",
    "toState" "MatchRequestState" NOT NULL,
    "actorId" TEXT,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "match_request_history_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "match_requests_eventId_key" ON "match_requests"("eventId");

-- CreateIndex
CREATE UNIQUE INDEX "match_requests_bookingId_key" ON "match_requests"("bookingId");

-- CreateIndex
CREATE INDEX "match_requests_clientId_createdAt_idx" ON "match_requests"("clientId", "createdAt");

-- CreateIndex
CREATE INDEX "match_requests_foxerId_state_idx" ON "match_requests"("foxerId", "state");

-- CreateIndex
CREATE INDEX "match_requests_mayorId_state_idx" ON "match_requests"("mayorId", "state");

-- CreateIndex
CREATE INDEX "match_requests_state_mayorDeadline_idx" ON "match_requests"("state", "mayorDeadline");

-- CreateIndex
CREATE INDEX "match_request_history_matchRequestId_createdAt_idx" ON "match_request_history"("matchRequestId", "createdAt");

-- AddForeignKey
ALTER TABLE "match_requests" ADD CONSTRAINT "match_requests_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_requests" ADD CONSTRAINT "match_requests_foxerId_fkey" FOREIGN KEY ("foxerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_requests" ADD CONSTRAINT "match_requests_mayorId_fkey" FOREIGN KEY ("mayorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_requests" ADD CONSTRAINT "match_requests_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "event_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_requests" ADD CONSTRAINT "match_requests_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_requests" ADD CONSTRAINT "match_requests_placeId_fkey" FOREIGN KEY ("placeId") REFERENCES "places"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_requests" ADD CONSTRAINT "match_requests_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "events"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_requests" ADD CONSTRAINT "match_requests_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_request_history" ADD CONSTRAINT "match_request_history_matchRequestId_fkey" FOREIGN KEY ("matchRequestId") REFERENCES "match_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_request_history" ADD CONSTRAINT "match_request_history_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- A request is at exactly one location: a Venue or a Place.
ALTER TABLE "match_requests" ADD CONSTRAINT "match_requests_one_location_check" CHECK (
  ("venueId" IS NOT NULL AND "placeId" IS NULL)
  OR ("placeId" IS NOT NULL AND "venueId" IS NULL)
);
