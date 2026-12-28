-- Who bears a refund an admin made of a booking (api#939).
CREATE TYPE "RefundFor" AS ENUM ('line', 'booking', 'platform');
ALTER TABLE "refunds" ADD COLUMN "refundFor" "RefundFor", ADD COLUMN "venueTransactionId" TEXT;
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_venueTransactionId_fkey" FOREIGN KEY ("venueTransactionId") REFERENCES "event_venue_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- Dashboard refunds an admin assigned before this.
UPDATE "refunds" r SET "refundFor" = v.decision::"RefundFor"
FROM "refund_reviews" v
WHERE v."refundId" = r.id AND v.decision IN ('line', 'booking', 'platform');
