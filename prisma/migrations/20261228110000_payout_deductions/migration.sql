-- api#928, api#929: what a refund takes off a payout, recorded once per refund,
-- whether or not the payout exists yet or was already sent.
CREATE TABLE "payout_deductions" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "sourceType" "PayoutSourceType" NOT NULL,
    "sourceId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "refundId" TEXT,
    "reverseAmount" DECIMAL(12,2),
    "reversalTriedAt" TIMESTAMP(3),
    "refusals" INTEGER NOT NULL DEFAULT 0,
    "refusedNote" TEXT,
    "settledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payout_deductions_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "payout_deductions_key_key" ON "payout_deductions"("key");
CREATE INDEX "payout_deductions_sourceType_sourceId_providerId_idx" ON "payout_deductions"("sourceType", "sourceId", "providerId");
CREATE INDEX "payout_deductions_settledAt_idx" ON "payout_deductions"("settledAt");
ALTER TABLE "payout_deductions" ADD CONSTRAINT "payout_deductions_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "refunds"("id") ON DELETE SET NULL ON UPDATE CASCADE;
