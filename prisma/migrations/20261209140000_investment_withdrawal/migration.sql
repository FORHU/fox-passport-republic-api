-- api#630 (ADR 0014): an owner may withdraw an accepted revenue share with
-- 30 days' notice. Four nullable columns, no backfill: every existing share
-- stays as it is until its owner withdraws it.
ALTER TABLE "partner_investments"
  ADD COLUMN "withdrawnAt" TIMESTAMP(3),
  ADD COLUMN "withdrawnById" TEXT,
  ADD COLUMN "shareEndsAt" TIMESTAMP(3),
  ADD COLUMN "shareEndNotifiedAt" TIMESTAMP(3);
