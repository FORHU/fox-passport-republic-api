-- One FoxPassport service fee for every ordinary booking, as versions an admin
-- drafts and activates. No version is created or activated here, so every
-- price stays exactly as it was ("legacy").
CREATE TYPE "FeePolicyMode" AS ENUM ('legacy', 'unified');

CREATE TABLE "fee_policy_versions" (
    "id" TEXT NOT NULL,
    "version" SERIAL NOT NULL,
    "mode" "FeePolicyMode" NOT NULL,
    "percentage" DECIMAL(5,2),
    "overridesEnabled" BOOLEAN NOT NULL DEFAULT false,
    "eventPercentage" DECIMAL(5,2),
    "venuePercentage" DECIMAL(5,2),
    "assetPercentage" DECIMAL(5,2),
    "servicePercentage" DECIMAL(5,2),
    "note" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "approvalReference" TEXT,
    "activatedById" TEXT,
    "activatedAt" TIMESTAMP(3),

    CONSTRAINT "fee_policy_versions_pkey" PRIMARY KEY ("id"),
    -- A unified policy has a rate; a return to the older fees has none.
    CONSTRAINT "fee_policy_versions_rate_check"
      CHECK (("mode" = 'unified') = ("percentage" IS NOT NULL)),
    CONSTRAINT "fee_policy_versions_range_check" CHECK (
      COALESCE("percentage", 0) BETWEEN 0 AND 100
      AND COALESCE("eventPercentage", 0) BETWEEN 0 AND 100
      AND COALESCE("venuePercentage", 0) BETWEEN 0 AND 100
      AND COALESCE("assetPercentage", 0) BETWEEN 0 AND 100
      AND COALESCE("servicePercentage", 0) BETWEEN 0 AND 100
    ),
    -- Nothing takes effect without saying who approved it and where.
    CONSTRAINT "fee_policy_versions_approval_check"
      CHECK ("activatedAt" IS NULL OR "approvalReference" IS NOT NULL)
);
CREATE UNIQUE INDEX "fee_policy_versions_version_key" ON "fee_policy_versions"("version");
CREATE INDEX "fee_policy_versions_activatedAt_idx" ON "fee_policy_versions"("activatedAt");
-- One draft at a time.
CREATE UNIQUE INDEX "fee_policy_versions_one_draft" ON "fee_policy_versions" ((true)) WHERE "activatedAt" IS NULL;

-- A version that took effect priced real bookings: it never changes again.
CREATE FUNCTION "fee_policy_versions_keep_activated"() RETURNS trigger AS $$
BEGIN
  IF OLD."activatedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'An activated fee policy version cannot be changed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "fee_policy_versions_keep_activated"
  BEFORE UPDATE ON "fee_policy_versions"
  FOR EACH ROW EXECUTE FUNCTION "fee_policy_versions_keep_activated"();

-- The policy each booking was priced under. Null: the older separate fees.
ALTER TABLE "events" ADD COLUMN "feePolicyId" TEXT;
ALTER TABLE "asset_bookings" ADD COLUMN "feePolicyId" TEXT;
ALTER TABLE "service_bookings" ADD COLUMN "feePolicyId" TEXT;
ALTER TABLE "match_quotes" ADD COLUMN "feePolicyId" TEXT;
ALTER TABLE "events" ADD CONSTRAINT "events_feePolicyId_fkey" FOREIGN KEY ("feePolicyId") REFERENCES "fee_policy_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "asset_bookings" ADD CONSTRAINT "asset_bookings_feePolicyId_fkey" FOREIGN KEY ("feePolicyId") REFERENCES "fee_policy_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "service_bookings" ADD CONSTRAINT "service_bookings_feePolicyId_fkey" FOREIGN KEY ("feePolicyId") REFERENCES "fee_policy_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "match_quotes" ADD CONSTRAINT "match_quotes_feePolicyId_fkey" FOREIGN KEY ("feePolicyId") REFERENCES "fee_policy_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
