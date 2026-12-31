-- A refund is recorded with the change or cancellation that owes it, then sent
-- to Stripe from its row until Stripe answers (api#851). Only adds nullable
-- columns: refunds made before this are not queued, sent or changed.

-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "currency" TEXT,
ADD COLUMN     "lastError" TEXT,
ADD COLUMN     "nextAttemptAt" TIMESTAMP(3),
ADD COLUMN     "providerIntent" TEXT,
ADD COLUMN     "sendKey" TEXT;

-- CreateIndex
CREATE INDEX "refunds_status_nextAttemptAt_idx" ON "refunds"("status", "nextAttemptAt");
