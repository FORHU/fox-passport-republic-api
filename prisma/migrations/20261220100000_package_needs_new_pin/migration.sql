-- A package that left a private Place has no map pin until its host chooses a
-- public one (api#840). No stored pin is changed here.
ALTER TABLE "event_templates" ADD COLUMN "needsNewPin" BOOLEAN NOT NULL DEFAULT false;
