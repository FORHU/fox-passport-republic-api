-- A provider is paid 72 hours after the booking ends or the customer confirms
-- it, whichever is later (api#984). Additive: past bookings have no recorded
-- confirmation, so theirs counts from the end.
ALTER TABLE "bookings" ADD COLUMN "customerConfirmedAt" TIMESTAMP(3);
ALTER TABLE "asset_bookings" ADD COLUMN "customerConfirmedAt" TIMESTAMP(3);
ALTER TABLE "service_bookings" ADD COLUMN "customerConfirmedAt" TIMESTAMP(3);
ALTER TABLE "payouts" ADD COLUMN "eligibleAt" TIMESTAMP(3);
