-- A pending, server-computed price review pauses payment for an unpaid
-- booking after an optional supplier leaves its package.
ALTER TABLE "bookings"
  ADD COLUMN "supplierWithdrawalPriceReview" JSONB;
