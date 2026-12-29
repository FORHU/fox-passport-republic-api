-- Agreement disputes and their permanent history (api#946). One about a booking
-- holds that Foxer's payouts for it while it is open.

CREATE TYPE "AgreementDisputeStatus" AS ENUM ('open', 'resolved', 'dismissed');
CREATE TYPE "AgreementDisputeCategory" AS ENUM ('payment', 'service_delivery', 'conduct', 'termination', 'other');
CREATE TYPE "AgreementDisputeEventType" AS ENUM ('opened', 'evidence', 'decided', 'adjustment');

CREATE TABLE "agreement_disputes" (
    "id" TEXT NOT NULL,
    "agreementId" TEXT NOT NULL,
    "foxerId" TEXT NOT NULL,
    "category" "AgreementDisputeCategory" NOT NULL,
    "bookingId" TEXT,
    "openedById" TEXT NOT NULL,
    "statement" TEXT NOT NULL,
    "status" "AgreementDisputeStatus" NOT NULL DEFAULT 'open',
    "decision" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "agreement_disputes_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "agreement_dispute_events" (
    "id" TEXT NOT NULL,
    "disputeId" TEXT NOT NULL,
    "type" "AgreementDisputeEventType" NOT NULL,
    "fromStatus" "AgreementDisputeStatus",
    "toStatus" "AgreementDisputeStatus" NOT NULL,
    "actorId" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "refundId" TEXT,
    "payoutId" TEXT,
    "amount" DECIMAL(12,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "agreement_dispute_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "agreement_disputes_agreementId_createdAt_idx"
  ON "agreement_disputes"("agreementId", "createdAt");
CREATE INDEX "agreement_disputes_status_createdAt_idx"
  ON "agreement_disputes"("status", "createdAt");
CREATE INDEX "agreement_disputes_foxerId_bookingId_idx"
  ON "agreement_disputes"("foxerId", "bookingId");
-- One open dispute for the same thing: a booking, also after the agreement was
-- renewed, or the agreement itself. There is no limit on how many a person has.
CREATE UNIQUE INDEX "agreement_disputes_one_open_per_booking"
  ON "agreement_disputes"("foxerId", "bookingId", "category")
  WHERE "status" = 'open' AND "bookingId" IS NOT NULL;
CREATE UNIQUE INDEX "agreement_disputes_one_open_per_agreement"
  ON "agreement_disputes"("agreementId", "category")
  WHERE "status" = 'open' AND "bookingId" IS NULL;
CREATE INDEX "agreement_dispute_events_disputeId_createdAt_idx"
  ON "agreement_dispute_events"("disputeId", "createdAt");

ALTER TABLE "agreement_disputes"
  ADD CONSTRAINT "agreement_disputes_agreementId_fkey"
  FOREIGN KEY ("agreementId") REFERENCES "agreements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "agreement_dispute_events"
  ADD CONSTRAINT "agreement_dispute_events_disputeId_fkey"
  FOREIGN KEY ("disputeId") REFERENCES "agreement_disputes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "agreement_disputes"
  ADD CONSTRAINT "agreement_disputes_decision_complete"
  CHECK (("status" = 'open' AND "decision" IS NULL AND "decidedById" IS NULL AND "decidedAt" IS NULL)
    OR ("status" IN ('resolved', 'dismissed') AND "decision" IS NOT NULL AND "decidedById" IS NOT NULL AND "decidedAt" IS NOT NULL));
ALTER TABLE "agreement_disputes"
  ADD CONSTRAINT "agreement_disputes_decided_by_another"
  CHECK ("decidedById" IS NULL OR "decidedById" <> "openedById");
ALTER TABLE "agreement_dispute_events"
  ADD CONSTRAINT "agreement_dispute_events_adjustment"
  CHECK (("type" = 'adjustment' AND "amount" IS NOT NULL AND num_nonnulls("refundId", "payoutId") = 1)
    OR ("type" <> 'adjustment' AND num_nonnulls("refundId", "payoutId", "amount") = 0));

CREATE FUNCTION "agreement_dispute_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'agreement disputes cannot be deleted'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'open' OR NEW."decision" IS NOT NULL
      OR NEW."decidedById" IS NOT NULL OR NEW."decidedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'an agreement dispute starts open'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM "agreements" a
      WHERE a."id" = NEW."agreementId" AND a."userId" = NEW."foxerId" AND a."contentHash" IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM "agreement_signatures" s
          WHERE s."agreementId" = a."id" AND s."capacity" = 'foxer'
            AND s."contentHash" = a."contentHash"
        )
        AND EXISTS (
          SELECT 1 FROM "agreement_signatures" s
          WHERE s."agreementId" = a."id" AND s."capacity" = 'company_representative'
            AND s."contentHash" = a."contentHash"
        )
    ) THEN
      RAISE EXCEPTION 'a dispute requires a signed agreement'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."status" <> 'open'
    OR NEW."status" NOT IN ('resolved', 'dismissed')
    OR to_jsonb(NEW) - ARRAY['status', 'decision', 'decidedById', 'decidedAt', 'updatedAt']
       IS DISTINCT FROM to_jsonb(OLD) - ARRAY['status', 'decision', 'decidedById', 'decidedAt', 'updatedAt'] THEN
    RAISE EXCEPTION 'agreement dispute cannot be changed after decision'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "agreement_disputes_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "agreement_disputes"
  FOR EACH ROW EXECUTE FUNCTION "agreement_dispute_guard"();
CREATE TRIGGER "agreement_dispute_events_permanent"
  BEFORE UPDATE OR DELETE ON "agreement_dispute_events"
  FOR EACH ROW EXECUTE FUNCTION "agreement_record_is_permanent"();
CREATE TRIGGER "agreement_dispute_events_no_truncate"
  BEFORE TRUNCATE ON "agreement_dispute_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "agreement_record_is_permanent"();
CREATE TRIGGER "agreement_disputes_no_truncate"
  BEFORE TRUNCATE ON "agreement_disputes"
  FOR EACH STATEMENT EXECUTE FUNCTION "agreement_record_is_permanent"();
