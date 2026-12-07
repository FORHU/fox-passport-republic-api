-- api#601: a public event can be reported, by its booking's id. Additive.
-- Down: Postgres can't drop an enum value; leave it (no row uses it unless
-- an event was reported).
ALTER TYPE "ReportTargetType" ADD VALUE 'event';
