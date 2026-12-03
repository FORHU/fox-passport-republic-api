-- api#526: quotations for venue and own-idea match requests. Additive: two
-- new enums and two new tables; nothing existing changes.
--
-- Down (if it has to be undone; quotations are lost):
--   DROP TABLE "match_quote_lines"; DROP TABLE "match_quotes";
--   DROP TYPE "MatchQuoteLineKind"; DROP TYPE "MatchQuoteStatus";

-- CreateEnum
CREATE TYPE "MatchQuoteStatus" AS ENUM ('sent', 'accepted', 'declined', 'expired');

-- CreateEnum
CREATE TYPE "MatchQuoteLineKind" AS ENUM ('service', 'asset', 'venue');

-- CreateTable
CREATE TABLE "match_quotes" (
    "id" TEXT NOT NULL,
    "matchRequestId" TEXT NOT NULL,
    "foxerId" TEXT NOT NULL,
    "status" "MatchQuoteStatus" NOT NULL DEFAULT 'sent',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "note" TEXT,
    "declineReason" TEXT,
    "respondedAt" TIMESTAMP(3),
    "itemsTotal" DECIMAL(12,2) NOT NULL,
    "platformFeeAmount" DECIMAL(12,2) NOT NULL,
    "processingFeeAmount" DECIMAL(12,2) NOT NULL,
    "totalAmount" DECIMAL(12,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "match_quotes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "match_quote_lines" (
    "id" TEXT NOT NULL,
    "quoteId" TEXT NOT NULL,
    "kind" "MatchQuoteLineKind" NOT NULL,
    "serviceId" TEXT,
    "assetId" TEXT,
    "venueId" TEXT,
    "providerId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "agreedPrice" DECIMAL(12,2) NOT NULL,
    "category" TEXT,
    "commissionPct" DECIMAL(5,2) NOT NULL,
    "commissionAmount" DECIMAL(12,2) NOT NULL,
    "platformFeePct" DECIMAL(5,2) NOT NULL,
    "platformFeeAmount" DECIMAL(12,2) NOT NULL,
    "processingFeeAmount" DECIMAL(12,2) NOT NULL,

    CONSTRAINT "match_quote_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "match_quotes_matchRequestId_createdAt_idx" ON "match_quotes"("matchRequestId", "createdAt");

-- CreateIndex
CREATE INDEX "match_quotes_status_expiresAt_idx" ON "match_quotes"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "match_quote_lines_quoteId_idx" ON "match_quote_lines"("quoteId");

-- AddForeignKey
ALTER TABLE "match_quotes" ADD CONSTRAINT "match_quotes_matchRequestId_fkey" FOREIGN KEY ("matchRequestId") REFERENCES "match_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_quotes" ADD CONSTRAINT "match_quotes_foxerId_fkey" FOREIGN KEY ("foxerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_quote_lines" ADD CONSTRAINT "match_quote_lines_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "match_quotes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_quote_lines" ADD CONSTRAINT "match_quote_lines_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_quote_lines" ADD CONSTRAINT "match_quote_lines_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_quote_lines" ADD CONSTRAINT "match_quote_lines_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "venues"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_quote_lines" ADD CONSTRAINT "match_quote_lines_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- At most one quotation waiting for the Citizen per request.
CREATE UNIQUE INDEX "match_quotes_one_sent_per_request" ON "match_quotes"("matchRequestId") WHERE "status" = 'sent';

-- Exactly one listing per line, the one its kind names.
ALTER TABLE "match_quote_lines" ADD CONSTRAINT "match_quote_lines_one_listing" CHECK (
  ("kind" = 'service' AND "serviceId" IS NOT NULL AND "assetId" IS NULL AND "venueId" IS NULL) OR
  ("kind" = 'asset' AND "assetId" IS NOT NULL AND "serviceId" IS NULL AND "venueId" IS NULL) OR
  ("kind" = 'venue' AND "venueId" IS NOT NULL AND "serviceId" IS NULL AND "assetId" IS NULL)
);

-- Whole quantities and no negative prices.
ALTER TABLE "match_quote_lines" ADD CONSTRAINT "match_quote_lines_amounts" CHECK ("quantity" >= 1 AND "agreedPrice" >= 0);
