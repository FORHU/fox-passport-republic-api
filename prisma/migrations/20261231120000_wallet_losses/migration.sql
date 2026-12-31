-- What FoxPassport loses on Tokens spent before their payment was undone (D19),
-- and who paid for a disputed payment. Adds only.
CREATE TABLE "wallet_losses" (
    "id" TEXT NOT NULL,
    "purchaseId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "paymentIntentId" TEXT,
    "units" INTEGER NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'PHP',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "wallet_losses_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "wallet_losses_purchaseId_idx" ON "wallet_losses"("purchaseId");
CREATE INDEX "wallet_losses_createdAt_idx" ON "wallet_losses"("createdAt");

ALTER TABLE "payment_disputes" ADD COLUMN "payerId" TEXT;
ALTER TABLE "payment_disputes" ADD COLUMN "walletPurchaseId" TEXT;
CREATE INDEX "payment_disputes_payerId_idx" ON "payment_disputes"("payerId");

-- Chargebacks recorded before this.
UPDATE "payment_disputes" d
SET "payerId" = COALESCE(i."payerId", a."userId", s."userId")
FROM "payments" p
LEFT JOIN "invoices" i ON i."id" = p."invoiceId"
LEFT JOIN "asset_bookings" a ON a."id" = p."assetBookingId"
LEFT JOIN "service_bookings" s ON s."id" = p."serviceBookingId"
WHERE d."paymentId" = p."id";

UPDATE "payment_disputes" d
SET "payerId" = w."userId", "walletPurchaseId" = w."id"
FROM "wallet_purchases" w
WHERE d."paymentId" IS NULL AND w."paymentIntentId" = d."paymentIntentId";
