-- api#934: each transfer is stored before Stripe is asked for it, and one payout
-- has at most one whose outcome isn't known.
CREATE TYPE "PayoutSendOutcome" AS ENUM ('sent', 'refused', 'dropped');

ALTER TABLE "payouts" ADD COLUMN "autoSend" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "payout_sends" (
    "id" TEXT NOT NULL,
    "payoutId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "destination" TEXT NOT NULL,
    "sourceChargeId" TEXT,
    "outcome" "PayoutSendOutcome",
    "transferId" TEXT,
    "error" TEXT,
    "tries" INTEGER NOT NULL DEFAULT 1,
    "leaseUntil" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "payout_sends_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "payout_sends_idempotencyKey_key" ON "payout_sends"("idempotencyKey");
CREATE INDEX "payout_sends_payoutId_idx" ON "payout_sends"("payoutId");
CREATE INDEX "payout_sends_outcome_leaseUntil_idx" ON "payout_sends"("outcome", "leaseUntil");
-- Not in the Prisma schema, which can't express it.
CREATE UNIQUE INDEX "payout_sends_one_open" ON "payout_sends"("payoutId") WHERE "outcome" IS NULL;
ALTER TABLE "payout_sends" ADD CONSTRAINT "payout_sends_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "payouts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
