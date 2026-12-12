-- Account deletion anonymises the user instead of removing the row (api#684).
ALTER TABLE "users" ADD COLUMN "deletedAt" TIMESTAMP(3);
