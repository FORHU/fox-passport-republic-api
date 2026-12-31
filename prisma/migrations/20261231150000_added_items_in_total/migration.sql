-- Whether an item added to a booking counts in the booking's stored totals.
-- Null: a package's own line, or an item added before this was recorded (its
-- charge was never in the total).
ALTER TABLE "event_asset_transactions" ADD COLUMN "inTotal" BOOLEAN;
ALTER TABLE "event_service_transactions" ADD COLUMN "inTotal" BOOLEAN;
