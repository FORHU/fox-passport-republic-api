-- api#562: the PaymentIntent last made to pay a booking, so the event
-- checkout can ask Stripe whether it is still under way before starting
-- another payment. Additive, nullable, no backfill.
-- Down: ALTER TABLE "bookings" DROP COLUMN "openPaymentIntentId";
ALTER TABLE "bookings" ADD COLUMN "openPaymentIntentId" TEXT;
