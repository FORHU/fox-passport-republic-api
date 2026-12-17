ALTER TABLE "payouts"
  ADD COLUMN "reversedAmount" DECIMAL(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN "reversalError" TEXT;
