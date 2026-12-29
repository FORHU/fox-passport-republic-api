-- Who an admin found responsible for a chargeback, and why (api#1003).
-- Only a record: it moves no money. Only adds a table.

CREATE TYPE "ChargebackResponsibility" AS ENUM ('provider', 'platform', 'client', 'undetermined');

CREATE TABLE "chargeback_assessments" (
    "id" TEXT NOT NULL,
    "disputeId" TEXT NOT NULL,
    "responsible" "ChargebackResponsibility" NOT NULL,
    "providerId" TEXT,
    "agreementId" TEXT,
    "reason" TEXT NOT NULL,
    "evidence" TEXT NOT NULL,
    "assessedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "chargeback_assessments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chargeback_assessments_provider" CHECK (
      ("responsible" = 'provider') = ("providerId" IS NOT NULL)
      AND ("agreementId" IS NULL OR "providerId" IS NOT NULL))
);

CREATE INDEX "chargeback_assessments_disputeId_createdAt_idx"
  ON "chargeback_assessments"("disputeId", "createdAt");

ALTER TABLE "chargeback_assessments"
  ADD CONSTRAINT "chargeback_assessments_disputeId_fkey"
  FOREIGN KEY ("disputeId") REFERENCES "payment_disputes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "chargeback_assessments"
  ADD CONSTRAINT "chargeback_assessments_agreementId_fkey"
  FOREIGN KEY ("agreementId") REFERENCES "agreements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
