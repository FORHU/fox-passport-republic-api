-- AlterEnum
ALTER TYPE "ReportTargetType" ADD VALUE 'message';

-- AlterTable
ALTER TABLE "reports" ADD COLUMN "snapshot" JSONB;
