-- api#537 phase 4: an Event Foxer asks every Investor for funds or services
-- for one of their Events; Investors answer with a proposal pointing back.
-- Additive only: a new table and one nullable column on proposals.

-- CreateEnum
CREATE TYPE "FundingNeed" AS ENUM ('funds', 'services', 'both');

-- CreateEnum
CREATE TYPE "FundingRequestStatus" AS ENUM ('open', 'answered', 'closed');

-- AlterTable
ALTER TABLE "partnership_proposals" ADD COLUMN     "fundingRequestId" TEXT;

-- CreateTable
CREATE TABLE "funding_requests" (
    "id" TEXT NOT NULL,
    "requesterId" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "needs" "FundingNeed" NOT NULL,
    "amountNeeded" DECIMAL(12,2),
    "servicesNeeded" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" "FundingRequestStatus" NOT NULL DEFAULT 'open',
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "funding_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "funding_requests_requesterId_idx" ON "funding_requests"("requesterId");

-- CreateIndex
CREATE INDEX "funding_requests_eventId_idx" ON "funding_requests"("eventId");

-- CreateIndex
CREATE INDEX "funding_requests_status_createdAt_idx" ON "funding_requests"("status", "createdAt");

-- CreateIndex
CREATE INDEX "partnership_proposals_fundingRequestId_idx" ON "partnership_proposals"("fundingRequestId");

-- AddForeignKey
ALTER TABLE "partnership_proposals" ADD CONSTRAINT "partnership_proposals_fundingRequestId_fkey" FOREIGN KEY ("fundingRequestId") REFERENCES "funding_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "funding_requests" ADD CONSTRAINT "funding_requests_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "funding_requests" ADD CONSTRAINT "funding_requests_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;
