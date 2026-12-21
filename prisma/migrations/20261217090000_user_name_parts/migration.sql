-- api#817: first, middle and last name, asked separately at sign-up.
-- Nullable with no default: existing rows are untouched and no table rewrite.
ALTER TABLE "users" ADD COLUMN "firstName" TEXT;
ALTER TABLE "users" ADD COLUMN "middleName" TEXT;
ALTER TABLE "users" ADD COLUMN "lastName" TEXT;
