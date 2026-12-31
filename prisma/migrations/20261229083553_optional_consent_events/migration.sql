-- CreateEnum
CREATE TYPE "OptionalConsentPurpose" AS ENUM ('marketing');

-- CreateEnum
CREATE TYPE "OptionalConsentAction" AS ENUM ('opted_in', 'withdrawn');

-- CreateTable
CREATE TABLE "optional_consent_events" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "purpose" "OptionalConsentPurpose" NOT NULL,
    "action" "OptionalConsentAction" NOT NULL,
    "context" "ConsentContext" NOT NULL,
    "idempotencyKey" VARCHAR(100) NOT NULL,
    "recordedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "optional_consent_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "optional_consent_events_userId_recordedAt_idx" ON "optional_consent_events"("userId", "recordedAt");

-- CreateIndex
CREATE UNIQUE INDEX "optional_consent_events_userId_idempotencyKey_key" ON "optional_consent_events"("userId", "idempotencyKey");

CREATE TRIGGER optional_consent_events_immutable
BEFORE UPDATE OR DELETE ON optional_consent_events
FOR EACH ROW EXECUTE FUNCTION reject_consent_record_change();
