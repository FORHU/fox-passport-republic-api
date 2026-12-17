-- Voice comments and private voice requests (api#810). Additive only.
CREATE TYPE "VoiceRequestStatus" AS ENUM ('pending', 'accepted', 'declined', 'expired');
CREATE TYPE "VoiceRequestAudience" AS ENUM ('everyone', 'following', 'nobody');

ALTER TABLE "feed_post_comments"
  ADD COLUMN "voiceUrl" TEXT,
  ADD COLUMN "voiceDurationMs" INTEGER,
  ADD COLUMN "voiceWaveform" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[];

ALTER TABLE "users" ADD COLUMN "voiceRequestsFrom" "VoiceRequestAudience" NOT NULL DEFAULT 'everyone';

CREATE TABLE "voice_requests" (
  "id" TEXT NOT NULL,
  "fromId" TEXT NOT NULL,
  "toId" TEXT NOT NULL,
  "contextPostId" TEXT,
  "helloUrl" TEXT NOT NULL,
  "helloDurationMs" INTEGER NOT NULL,
  "helloWaveform" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[],
  "holdBought" INTEGER NOT NULL,
  "holdEarned" INTEGER NOT NULL,
  "status" "VoiceRequestStatus" NOT NULL DEFAULT 'pending',
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "answeredAt" TIMESTAMP(3),
  "conversationId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "voice_requests_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "voice_requests_toId_status_idx" ON "voice_requests"("toId", "status");
CREATE INDEX "voice_requests_fromId_createdAt_idx" ON "voice_requests"("fromId", "createdAt");
CREATE INDEX "voice_requests_status_expiresAt_idx" ON "voice_requests"("status", "expiresAt");
CREATE INDEX "voice_requests_conversationId_idx" ON "voice_requests"("conversationId");
CREATE UNIQUE INDEX "voice_requests_one_pending_per_pair" ON "voice_requests"("fromId", "toId") WHERE "status" = 'pending';

ALTER TABLE "voice_requests" ADD CONSTRAINT "voice_requests_fromId_fkey" FOREIGN KEY ("fromId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
