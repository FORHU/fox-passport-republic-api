-- Days a Provider or Event Foxer has marked themselves unavailable, as a
-- person (feat/foxer-unavailability-calendar). A new table only: no row means
-- available, as today. Additive; nothing existing is read or changed.
--
-- Down (if it has to be undone):
--   DROP TABLE "foxer_unavailability";

CREATE TABLE "foxer_unavailability" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "startDate" DATE NOT NULL,
  "endDate" DATE NOT NULL,
  "reason" VARCHAR(200),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "foxer_unavailability_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "foxer_unavailability_range_check" CHECK ("endDate" >= "startDate")
);

CREATE INDEX "foxer_unavailability_userId_startDate_endDate_idx"
  ON "foxer_unavailability"("userId", "startDate", "endDate");

ALTER TABLE "foxer_unavailability"
  ADD CONSTRAINT "foxer_unavailability_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
