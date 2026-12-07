-- api#578: a public event needs the venue owner's agreement (and, for a
-- package, the Event Foxer's) before it is listed, and payment waits for it.
-- Additive.

CREATE TYPE "PublicAgreementRole" AS ENUM ('venue_owner', 'event_foxer');
CREATE TYPE "PublicAgreementStatus" AS ENUM ('pending', 'agreed', 'declined', 'countered', 'expired');

-- One row per party who must agree to one booking's public event.
CREATE TABLE "public_event_agreements" (
  "id" TEXT NOT NULL,
  "bookingId" TEXT NOT NULL,
  "partyId" TEXT NOT NULL,
  "role" "PublicAgreementRole" NOT NULL,
  "status" "PublicAgreementStatus" NOT NULL DEFAULT 'pending',
  -- Changed terms the party proposes (status countered).
  "proposedOpenSpots" INTEGER,
  "proposedNotes" VARCHAR(500),
  "reason" VARCHAR(300),
  "deadlineAt" TIMESTAMP(3) NOT NULL,
  "remindedAt" TIMESTAMP(3),
  "answeredAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "public_event_agreements_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "public_event_agreements_proposedOpenSpots_check" CHECK ("proposedOpenSpots" IS NULL OR "proposedOpenSpots" > 0)
);

CREATE UNIQUE INDEX "public_event_agreements_bookingId_partyId_key" ON "public_event_agreements"("bookingId", "partyId");
CREATE INDEX "public_event_agreements_partyId_status_idx" ON "public_event_agreements"("partyId", "status");
CREATE INDEX "public_event_agreements_status_deadlineAt_idx" ON "public_event_agreements"("status", "deadlineAt");

ALTER TABLE "public_event_agreements"
  ADD CONSTRAINT "public_event_agreements_bookingId_fkey"
  FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "public_event_agreements"
  ADD CONSTRAINT "public_event_agreements_partyId_fkey"
  FOREIGN KEY ("partyId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The listing: when everyone agreed (null = waiting), the time to pay after
-- that, and the house rules agreed with the owner.
ALTER TABLE "booking_public_listings" ADD COLUMN "agreedAt" TIMESTAMP(3);
ALTER TABLE "booking_public_listings" ADD COLUMN "payBy" TIMESTAMP(3);
ALTER TABLE "booking_public_listings" ADD COLUMN "notes" VARCHAR(500);

-- Listings made before this stay listed as they were (public events are off
-- everywhere until the team agrees, so there are none in use).
UPDATE "booking_public_listings" SET "agreedAt" = "createdAt";

-- Down (if it has to be undone):
--   ALTER TABLE "booking_public_listings" DROP COLUMN "notes", DROP COLUMN "payBy", DROP COLUMN "agreedAt";
--   DROP TABLE "public_event_agreements";
--   DROP TYPE "PublicAgreementStatus";
--   DROP TYPE "PublicAgreementRole";
