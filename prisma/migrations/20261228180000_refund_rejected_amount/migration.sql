-- What a refund an admin rejected was for: its `amount` is what went back, so 0 (api#965).
-- Refunds rejected before this keep their amount; api#940 lists them.
ALTER TABLE "refunds" ADD COLUMN "rejectedAmount" DECIMAL(12,2);
