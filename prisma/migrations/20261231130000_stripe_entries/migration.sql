-- Stripe's balance movements and their costs (D20). Adds only.
CREATE TABLE "stripe_entries" (
    "id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "sourceId" TEXT,
    "paymentIntentId" TEXT,
    "sourceAmount" DECIMAL(14,2),
    "sourceCurrency" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,
    "net" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "exchangeRate" DECIMAL(20,10),
    "processingCost" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "conversionCost" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "payoutCost" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "disputeCost" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "otherCost" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stripe_entries_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "stripe_entries_createdAt_idx" ON "stripe_entries"("createdAt");
CREATE INDEX "stripe_entries_paymentIntentId_idx" ON "stripe_entries"("paymentIntentId");
CREATE INDEX "stripe_entries_sourceId_idx" ON "stripe_entries"("sourceId");
