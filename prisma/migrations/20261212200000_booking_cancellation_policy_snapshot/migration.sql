-- api#710: keep the cancellation policy a customer agreed to with the booking.
ALTER TABLE "bookings" ADD COLUMN "cancellationPolicySnapshot" JSONB;
ALTER TABLE "service_bookings" ADD COLUMN "cancellationPolicySnapshot" JSONB;
ALTER TABLE "asset_bookings" ADD COLUMN "cancellationPolicySnapshot" JSONB;
ALTER TABLE "event_asset_transactions" ADD COLUMN "cancellationPolicySnapshot" JSONB;
ALTER TABLE "event_service_transactions" ADD COLUMN "cancellationPolicySnapshot" JSONB;
ALTER TABLE "event_venue_transactions" ADD COLUMN "cancellationPolicySnapshot" JSONB;
