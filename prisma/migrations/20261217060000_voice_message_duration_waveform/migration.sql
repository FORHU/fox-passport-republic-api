-- How long a voice chat message runs and its bars, so the app draws it before
-- it is played (api#814). Additive only; older messages keep both empty.
ALTER TABLE "messages"
  ADD COLUMN "voiceDurationMs" INTEGER,
  ADD COLUMN "voiceWaveform" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[];
