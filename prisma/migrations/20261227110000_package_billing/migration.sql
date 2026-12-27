-- api#858: a package is priced per day (today's behaviour, the default for
-- every existing package) or once per event. Only adds a type and columns.
-- CreateEnum
CREATE TYPE "PackageBilling" AS ENUM ('per_day', 'per_event');

-- AlterTable
ALTER TABLE "event_templates" ADD COLUMN     "billing" "PackageBilling" NOT NULL DEFAULT 'per_day';

-- AlterTable
ALTER TABLE "events" ADD COLUMN     "packageBilling" "PackageBilling";
