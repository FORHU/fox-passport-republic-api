-- Set with a booking's completion and cleared once its payouts are recorded, so
-- a stop in between is found (api#954). Past bookings keep null: nothing is paid
-- for them by itself.
ALTER TABLE "bookings" ADD COLUMN "payoutsDueAt" TIMESTAMP(3);
CREATE INDEX "bookings_payoutsDueAt_idx" ON "bookings"("payoutsDueAt");
ALTER TABLE "asset_bookings" ADD COLUMN "payoutsDueAt" TIMESTAMP(3);
CREATE INDEX "asset_bookings_payoutsDueAt_idx" ON "asset_bookings"("payoutsDueAt");
ALTER TABLE "service_bookings" ADD COLUMN "payoutsDueAt" TIMESTAMP(3);
CREATE INDEX "service_bookings_payoutsDueAt_idx" ON "service_bookings"("payoutsDueAt");
