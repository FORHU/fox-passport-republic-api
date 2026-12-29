-- CreateEnum
CREATE TYPE "ConsentDocumentType" AS ENUM ('terms', 'privacy');

-- CreateEnum
CREATE TYPE "ConsentDocumentStatus" AS ENUM ('draft', 'approved', 'retired');

-- CreateEnum
CREATE TYPE "ConsentContext" AS ENUM ('registration', 'checkout', 'foxer_onboarding');

-- CreateEnum
CREATE TYPE "ConsentRecordAction" AS ENUM ('accepted', 'withdrawn');

-- CreateTable
CREATE TABLE "consent_document_versions" (
    "id" TEXT NOT NULL,
    "type" "ConsentDocumentType" NOT NULL,
    "version" VARCHAR(100) NOT NULL,
    "status" "ConsentDocumentStatus" NOT NULL DEFAULT 'draft',
    "canonicalMarkdown" TEXT NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "publicUrl" VARCHAR(2048) NOT NULL,
    "contexts" "ConsentContext"[],
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consent_document_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "consent_records" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "documentVersionId" TEXT,
    "documentType" VARCHAR(40) NOT NULL,
    "documentVersion" VARCHAR(100) NOT NULL,
    "documentSha256" CHAR(64) NOT NULL,
    "documentStatusSnapshot" "ConsentDocumentStatus",
    "action" "ConsentRecordAction" NOT NULL,
    "context" "ConsentContext" NOT NULL,
    "subjectType" VARCHAR(40),
    "subjectId" VARCHAR(100),
    "subjectSha256" CHAR(64),
    "idempotencyKey" VARCHAR(100) NOT NULL,
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "consent_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "consent_document_versions_type_status_createdAt_idx" ON "consent_document_versions"("type", "status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "consent_document_versions_type_version_key" ON "consent_document_versions"("type", "version");

-- CreateIndex
CREATE INDEX "consent_records_userId_acceptedAt_idx" ON "consent_records"("userId", "acceptedAt");

-- CreateIndex
CREATE INDEX "consent_records_subjectType_subjectId_idx" ON "consent_records"("subjectType", "subjectId");

-- CreateIndex
CREATE UNIQUE INDEX "consent_records_userId_idempotencyKey_key" ON "consent_records"("userId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "consent_records" ADD CONSTRAINT "consent_records_documentVersionId_fkey" FOREIGN KEY ("documentVersionId") REFERENCES "consent_document_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A consent version is content-addressed. Approval creates a new row/version;
-- neither its text nor its status can be rewritten after it is recorded.
CREATE FUNCTION reject_consent_record_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'consent evidence is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER consent_document_versions_immutable
BEFORE UPDATE OR DELETE ON consent_document_versions
FOR EACH ROW EXECUTE FUNCTION reject_consent_record_change();

CREATE TRIGGER consent_records_immutable
BEFORE UPDATE OR DELETE ON consent_records
FOR EACH ROW EXECUTE FUNCTION reject_consent_record_change();
