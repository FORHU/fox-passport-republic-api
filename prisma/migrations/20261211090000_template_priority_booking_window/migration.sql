-- api#675: a package's priority booking window. Citizens with a verified
-- identity book from "priorityOpenAt", everyone from "publicOpenAt". A
-- nullable column (no backfill, no rewrite) and a check that a priority date
-- always has a later public date. Every existing row has "priorityOpenAt"
-- NULL, so the check holds for them.
--
-- Down:
--   ALTER TABLE "event_templates" DROP CONSTRAINT "event_templates_booking_window_check";
--   ALTER TABLE "event_templates" DROP COLUMN "priorityOpenAt";
ALTER TABLE "event_templates" ADD COLUMN "priorityOpenAt" TIMESTAMP(3);

ALTER TABLE "event_templates"
  ADD CONSTRAINT "event_templates_booking_window_check"
  CHECK (
    "priorityOpenAt" IS NULL
    OR ("publicOpenAt" IS NOT NULL AND "publicOpenAt" > "priorityOpenAt")
  );
