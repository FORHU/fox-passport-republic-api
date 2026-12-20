-- An account asking the booker for an invitation sent to another email (api#840).
CREATE TYPE "InvitationClaimStatus" AS ENUM ('pending', 'approved', 'declined');

CREATE TABLE "invitation_claims" (
    "id" TEXT NOT NULL,
    "attendeeId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" "InvitationClaimStatus" NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decidedAt" TIMESTAMP(3),

    CONSTRAINT "invitation_claims_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "invitation_claims_attendeeId_userId_key"
    ON "invitation_claims"("attendeeId", "userId");

CREATE INDEX "invitation_claims_userId_idx" ON "invitation_claims"("userId");

ALTER TABLE "invitation_claims"
    ADD CONSTRAINT "invitation_claims_attendeeId_fkey"
    FOREIGN KEY ("attendeeId") REFERENCES "booking_attendees"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "invitation_claims"
    ADD CONSTRAINT "invitation_claims_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
