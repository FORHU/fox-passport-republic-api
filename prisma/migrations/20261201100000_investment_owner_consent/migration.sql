-- api#537 phase 1: an investor's revenue share is paid only after the target
-- Venue's Mayor or Event's Owner accepts it. Additive only: existing rows get
-- NULL, so their shares pause until the owner accepts (no backfill, by design).

-- AlterTable
ALTER TABLE "partner_investments" ADD COLUMN     "ownerAcceptedAt" TIMESTAMP(3),
ADD COLUMN     "ownerAcceptedById" TEXT;

-- AlterTable
ALTER TABLE "partnership_proposals" ADD COLUMN     "revenueSharePercent" DOUBLE PRECISION;

-- CreateIndex
CREATE INDEX "partner_investments_targetVenueId_idx" ON "partner_investments"("targetVenueId");

-- CreateIndex
CREATE INDEX "partner_investments_targetEventId_idx" ON "partner_investments"("targetEventId");

-- AddForeignKey
ALTER TABLE "partner_investments" ADD CONSTRAINT "partner_investments_ownerAcceptedById_fkey" FOREIGN KEY ("ownerAcceptedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
