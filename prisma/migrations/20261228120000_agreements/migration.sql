-- Agreements between Foxers and the company operating FoxPassport (api#942,
-- docs/adr/0016). New tables only; nothing existing is touched.

-- CreateEnum
CREATE TYPE "AgreementTemplateVersionStatus" AS ENUM ('draft', 'published', 'retired');

-- CreateEnum
CREATE TYPE "AgreementStatus" AS ENUM ('draft', 'awaiting_acceptance', 'awaiting_countersignature', 'active', 'expired', 'terminated', 'superseded', 'declined', 'withdrawn');

-- CreateEnum
CREATE TYPE "AgreementKind" AS ENUM ('original', 'amendment', 'renewal');

-- CreateEnum
CREATE TYPE "AgreementSignerCapacity" AS ENUM ('foxer', 'company_representative');

-- CreateTable
CREATE TABLE "agreement_templates" (
    "id" TEXT NOT NULL,
    "role" "RoleType" NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agreement_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agreement_template_versions" (
    "id" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "AgreementTemplateVersionStatus" NOT NULL DEFAULT 'draft',
    "title" TEXT NOT NULL,
    "clauses" JSONB NOT NULL,
    "termsDefinition" JSONB NOT NULL,
    "createdById" TEXT NOT NULL,
    "publishedById" TEXT,
    "publishedAt" TIMESTAMP(3),
    "retiredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agreement_template_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agreements" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "RoleType" NOT NULL,
    "kind" "AgreementKind" NOT NULL DEFAULT 'original',
    "previousAgreementId" TEXT,
    "templateVersionId" TEXT NOT NULL,
    "terms" JSONB NOT NULL,
    "effectiveAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "contentHash" TEXT,
    "partyName" TEXT,
    "signBy" TIMESTAMP(3),
    "status" "AgreementStatus" NOT NULL DEFAULT 'draft',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agreements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agreement_signatures" (
    "id" TEXT NOT NULL,
    "agreementId" TEXT NOT NULL,
    "signerId" TEXT NOT NULL,
    "signerName" TEXT NOT NULL,
    "capacity" "AgreementSignerCapacity" NOT NULL,
    "contentHash" TEXT NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "signedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agreement_signatures_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agreement_events" (
    "id" TEXT NOT NULL,
    "agreementId" TEXT NOT NULL,
    "fromStatus" "AgreementStatus",
    "toStatus" "AgreementStatus" NOT NULL,
    "actorId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agreement_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "agreement_templates_role_key" ON "agreement_templates"("role");

-- CreateIndex
CREATE UNIQUE INDEX "agreement_template_versions_templateId_version_key" ON "agreement_template_versions"("templateId", "version");

-- CreateIndex
CREATE INDEX "agreements_userId_role_idx" ON "agreements"("userId", "role");

-- CreateIndex
CREATE INDEX "agreements_status_expiresAt_idx" ON "agreements"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "agreements_status_signBy_idx" ON "agreements"("status", "signBy");

-- CreateIndex
CREATE INDEX "agreements_previousAgreementId_idx" ON "agreements"("previousAgreementId");

-- CreateIndex
CREATE INDEX "agreements_templateVersionId_idx" ON "agreements"("templateVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "agreement_signatures_agreementId_capacity_key" ON "agreement_signatures"("agreementId", "capacity");

-- CreateIndex
CREATE INDEX "agreement_events_agreementId_createdAt_idx" ON "agreement_events"("agreementId", "createdAt");

-- AddForeignKey
ALTER TABLE "agreement_template_versions" ADD CONSTRAINT "agreement_template_versions_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "agreement_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agreements" ADD CONSTRAINT "agreements_templateVersionId_fkey" FOREIGN KEY ("templateVersionId") REFERENCES "agreement_template_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agreements" ADD CONSTRAINT "agreements_previousAgreementId_fkey" FOREIGN KEY ("previousAgreementId") REFERENCES "agreements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agreement_signatures" ADD CONSTRAINT "agreement_signatures_agreementId_fkey" FOREIGN KEY ("agreementId") REFERENCES "agreements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agreement_events" ADD CONSTRAINT "agreement_events_agreementId_fkey" FOREIGN KEY ("agreementId") REFERENCES "agreements"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- By hand from here: Prisma can't express any of this.

-- One published version for each template, and one active agreement for each
-- person and role.
CREATE UNIQUE INDEX "agreement_template_versions_one_published"
  ON "agreement_template_versions"("templateId") WHERE "status" = 'published';
CREATE UNIQUE INDEX "agreements_one_active_per_user_role"
  ON "agreements"("userId", "role") WHERE "status" = 'active';

ALTER TABLE "agreements"
  ADD CONSTRAINT "agreements_expires_after_effective"
    CHECK ("expiresAt" IS NULL OR "expiresAt" > "effectiveAt"),
  -- An amendment or a renewal names what it replaces; an original doesn't.
  ADD CONSTRAINT "agreements_previous_matches_kind"
    CHECK (("kind" = 'original') = ("previousAgreementId" IS NULL)),
  -- Nothing reaches the Foxer without a hash, their name and a deadline.
  ADD CONSTRAINT "agreements_sent_is_complete"
    CHECK ("status" IN ('draft', 'withdrawn') OR (
      "contentHash" IS NOT NULL AND "partyName" IS NOT NULL
      AND "signBy" IS NOT NULL));

-- Legal records can't be rewritten, whatever code or person asks. The table
-- owner can still disable a trigger, so this guards against bugs and mistakes,
-- not against whoever administers the database.
--
-- A later migration that backfills a new column on these tables has to disable
-- the trigger around the backfill, on purpose and in review.

CREATE FUNCTION "agreement_record_is_permanent"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% on % is not allowed: agreement records are permanent',
    TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER "agreement_signatures_permanent"
  BEFORE UPDATE OR DELETE ON "agreement_signatures"
  FOR EACH ROW EXECUTE FUNCTION "agreement_record_is_permanent"();
CREATE TRIGGER "agreement_events_permanent"
  BEFORE UPDATE OR DELETE ON "agreement_events"
  FOR EACH ROW EXECUTE FUNCTION "agreement_record_is_permanent"();
CREATE TRIGGER "agreements_no_delete"
  BEFORE DELETE ON "agreements"
  FOR EACH ROW EXECUTE FUNCTION "agreement_record_is_permanent"();
-- The role is part of what every version under it says.
CREATE TRIGGER "agreement_templates_permanent"
  BEFORE UPDATE ON "agreement_templates"
  FOR EACH ROW EXECUTE FUNCTION "agreement_record_is_permanent"();

-- TRUNCATE skips row triggers, so it is refused separately.
CREATE TRIGGER "agreement_templates_no_truncate"
  BEFORE TRUNCATE ON "agreement_templates"
  FOR EACH STATEMENT EXECUTE FUNCTION "agreement_record_is_permanent"();
CREATE TRIGGER "agreement_template_versions_no_truncate"
  BEFORE TRUNCATE ON "agreement_template_versions"
  FOR EACH STATEMENT EXECUTE FUNCTION "agreement_record_is_permanent"();
CREATE TRIGGER "agreements_no_truncate"
  BEFORE TRUNCATE ON "agreements"
  FOR EACH STATEMENT EXECUTE FUNCTION "agreement_record_is_permanent"();
CREATE TRIGGER "agreement_signatures_no_truncate"
  BEFORE TRUNCATE ON "agreement_signatures"
  FOR EACH STATEMENT EXECUTE FUNCTION "agreement_record_is_permanent"();
CREATE TRIGGER "agreement_events_no_truncate"
  BEFORE TRUNCATE ON "agreement_events"
  FOR EACH STATEMENT EXECUTE FUNCTION "agreement_record_is_permanent"();

-- A version is free to change while it is a draft. After that only
-- published -> retired is allowed, and nothing but the status moves with it.
CREATE FUNCTION "agreement_template_version_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'draft' THEN
      RAISE EXCEPTION 'a template version starts as a draft'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF OLD."status" <> 'draft' THEN
      RAISE EXCEPTION 'a published template version cannot be deleted'
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD."status" = 'draft' THEN
    IF NEW."status" NOT IN ('draft', 'published') THEN
      RAISE EXCEPTION 'template version cannot go from % to %', OLD."status", NEW."status"
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NOT (OLD."status" = 'published' AND NEW."status" = 'retired')
    OR to_jsonb(NEW) - ARRAY['status', 'retiredAt', 'updatedAt']
       IS DISTINCT FROM to_jsonb(OLD) - ARRAY['status', 'retiredAt', 'updatedAt']
  THEN
    RAISE EXCEPTION 'a published template version cannot be changed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "agreement_template_versions_guard"
  BEFORE INSERT OR UPDATE OR DELETE ON "agreement_template_versions"
  FOR EACH ROW EXECUTE FUNCTION "agreement_template_version_guard"();

-- Once sent, only an agreement's status moves, and only along these steps.
-- Comparing whole rows keeps a column added later frozen by default.
CREATE FUNCTION "agreement_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'draft' THEN
      RAISE EXCEPTION 'an agreement starts as a draft'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;

  -- The template must be for this role, and what it replaces must be this
  -- person's, for the same role. Once sent, none of these can change.
  IF TG_OP = 'INSERT' OR OLD."status" = 'draft' THEN
    IF NOT EXISTS (
      SELECT 1 FROM "agreement_template_versions" v
      JOIN "agreement_templates" t ON t."id" = v."templateId"
      WHERE v."id" = NEW."templateVersionId" AND t."role" = NEW."role"
    ) THEN
      RAISE EXCEPTION 'the template version is not for this role'
        USING ERRCODE = 'restrict_violation';
    END IF;
    IF NEW."previousAgreementId" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "agreements" p
      WHERE p."id" = NEW."previousAgreementId" AND p."status" <> 'draft'
        AND p."userId" = NEW."userId" AND p."role" = NEW."role"
    ) THEN
      RAISE EXCEPTION 'the previous agreement is not this person''s for this role'
        USING ERRCODE = 'restrict_violation';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    RETURN NEW;
  END IF;

  IF OLD."status" <> 'draft'
    AND to_jsonb(NEW) - ARRAY['status', 'updatedAt']
        IS DISTINCT FROM to_jsonb(OLD) - ARRAY['status', 'updatedAt']
  THEN
    RAISE EXCEPTION 'an agreement cannot be changed once it was sent'
      USING ERRCODE = 'restrict_violation';
  END IF;

  IF NEW."status" = OLD."status" THEN
    RETURN NEW;
  END IF;

  IF (OLD."status"::text, NEW."status"::text) NOT IN (
    ('draft', 'awaiting_acceptance'),
    ('draft', 'withdrawn'),
    ('awaiting_acceptance', 'awaiting_countersignature'),
    ('awaiting_acceptance', 'declined'),
    ('awaiting_acceptance', 'withdrawn'),
    ('awaiting_countersignature', 'active'),
    -- The Foxer takes their acceptance back.
    ('awaiting_countersignature', 'declined'),
    ('awaiting_countersignature', 'withdrawn'),
    ('active', 'expired'),
    ('active', 'terminated'),
    ('active', 'superseded')
  ) THEN
    RAISE EXCEPTION 'agreement cannot go from % to %', OLD."status", NEW."status"
      USING ERRCODE = 'restrict_violation';
  END IF;

  -- The signatures come first: no state claims one that isn't stored.
  IF NEW."status" IN ('awaiting_countersignature', 'active') AND NOT EXISTS (
    SELECT 1 FROM "agreement_signatures" s
    WHERE s."agreementId" = NEW."id" AND s."capacity" = 'foxer'
      AND s."signerId" = NEW."userId" AND s."contentHash" = NEW."contentHash"
  ) THEN
    RAISE EXCEPTION 'the agreement has no matching acceptance'
      USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW."status" = 'active' AND NOT EXISTS (
    SELECT 1 FROM "agreement_signatures" s
    WHERE s."agreementId" = NEW."id" AND s."capacity" = 'company_representative'
      AND s."signerId" <> NEW."userId" AND s."contentHash" = NEW."contentHash"
  ) THEN
    RAISE EXCEPTION 'the agreement has no matching countersignature'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "agreements_guard"
  BEFORE INSERT OR UPDATE ON "agreements"
  FOR EACH ROW EXECUTE FUNCTION "agreement_guard"();

-- A signature is only stored for the step it belongs to: the Foxer's own while
-- acceptance is awaited, then someone else's for the company, each for exactly
-- the text and terms that were sent. The row lock keeps the state still.
CREATE FUNCTION "agreement_signature_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  a "agreements"%ROWTYPE;
BEGIN
  SELECT * INTO a FROM "agreements" WHERE "id" = NEW."agreementId" FOR SHARE;
  IF NOT FOUND OR NEW."contentHash" IS DISTINCT FROM a."contentHash" OR NOT (
    (NEW."capacity" = 'foxer' AND a."status" = 'awaiting_acceptance'
      AND NEW."signerId" = a."userId" AND NEW."signerName" = a."partyName")
    OR (NEW."capacity" = 'company_representative'
      AND a."status" = 'awaiting_countersignature'
      AND NEW."signerId" <> a."userId")
  ) THEN
    RAISE EXCEPTION 'the signature does not match the agreement'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "agreement_signatures_guard"
  BEFORE INSERT ON "agreement_signatures"
  FOR EACH ROW EXECUTE FUNCTION "agreement_signature_guard"();
