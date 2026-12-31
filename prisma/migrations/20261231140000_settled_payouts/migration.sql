-- What a payout was sent as, when the client's payment settled in another
-- currency. Adds only: existing payouts were sent as they are.
ALTER TABLE "payouts" ADD COLUMN "settledAmount" DECIMAL(12,2);
ALTER TABLE "payouts" ADD COLUMN "settledCurrency" TEXT;
ALTER TABLE "payout_sends" ADD COLUMN "settledAmount" DECIMAL(12,2);
ALTER TABLE "payout_sends" ADD COLUMN "settledCurrency" TEXT;
