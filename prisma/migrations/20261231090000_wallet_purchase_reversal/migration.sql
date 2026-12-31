-- Tokens and voice messages whose payment was refunded or disputed are taken
-- back. Adds only: existing purchases keep 0, as none was ever reversed here.
ALTER TYPE "VoiceEntryType" ADD VALUE IF NOT EXISTS 'reversed';

ALTER TABLE "wallet_purchases" ADD COLUMN "reversedUnits" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "wallet_purchases" ADD COLUMN "takenBackUnits" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "wallet_purchases" ADD COLUMN "reversedAt" TIMESTAMP(3);

CREATE INDEX "wallet_purchases_paymentIntentId_idx" ON "wallet_purchases"("paymentIntentId");
