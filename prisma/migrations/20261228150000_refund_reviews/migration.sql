-- Refunds made in Stripe's dashboard, and the ones an admin has to assign (api#938).
ALTER TABLE "refunds" ADD COLUMN "external" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "refund_reviews" (
    "id" TEXT NOT NULL,
    "refundId" TEXT NOT NULL,
    "bookingIds" TEXT[],
    "sourceId" TEXT,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "closedById" TEXT,
    "decision" TEXT,
    "lineId" TEXT,

    CONSTRAINT "refund_reviews_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "refund_reviews_refundId_key" ON "refund_reviews"("refundId");
CREATE INDEX "refund_reviews_closedAt_idx" ON "refund_reviews"("closedAt");
ALTER TABLE "refund_reviews" ADD CONSTRAINT "refund_reviews_refundId_fkey" FOREIGN KEY ("refundId") REFERENCES "refunds"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Gear and service refunds that went through before this were settled by the
-- old rule (api#702), which stopped or noted their payout. Marked as done, so
-- the refund sweep doesn't take them off a second time.
UPDATE "refunds" SET "clawedBackAt" = "updatedAt"
WHERE "status" = 'succeeded' AND "clawedBackAt" IS NULL
  AND ("assetBookingId" IS NOT NULL OR "serviceBookingId" IS NOT NULL);
