-- api#924: what an admin's refund of one Event line takes back from payouts,
-- decided when it is made and taken once, when the refund goes through.
-- Existing refunds keep null: theirs was taken when they were sent.
ALTER TABLE "refunds" ADD COLUMN "supplierClawback" DECIMAL(12,2);
ALTER TABLE "refunds" ADD COLUMN "commissionClawback" DECIMAL(12,2);
ALTER TABLE "refunds" ADD COLUMN "clawedBackAt" TIMESTAMP(3);
