-- A personal code for every citizen (api#605). Steps ordered so the table is not rewritten:
-- add the column empty, fill the existing users, default it for new users, require it.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "personalCode" TEXT;

-- Backfill: one random code per existing user (122 random bits, no dashes)
UPDATE "users" SET "personalCode" = replace(gen_random_uuid()::text, '-', '') WHERE "personalCode" IS NULL;

-- New users get theirs from the database, whichever way they sign up
ALTER TABLE "users" ALTER COLUMN "personalCode" SET DEFAULT replace((gen_random_uuid())::text, '-'::text, ''::text);
ALTER TABLE "users" ALTER COLUMN "personalCode" SET NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "users_personalCode_key" ON "users"("personalCode");
