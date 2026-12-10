-- Paid voice messages (api#658).
CREATE TYPE "VoiceEntryType" AS ENUM ('purchase', 'spend', 'returned');

ALTER TABLE "conversations" ADD COLUMN "voicePayerId" TEXT,
ADD COLUMN "voicePayingStoppedAt" TIMESTAMP(3);

CREATE TABLE "voice_packages" (
    "id" TEXT NOT NULL,
    "messages" INTEGER NOT NULL,
    "pricePhp" DECIMAL(10,2) NOT NULL,
    "priceTokens" INTEGER NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "voice_packages_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "voice_balances" (
    "userId" TEXT NOT NULL,
    "remaining" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "voice_balances_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "voice_balances_remaining_not_negative" CHECK ("remaining" >= 0)
);

CREATE TABLE "voice_entries" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "delta" INTEGER NOT NULL,
    "type" "VoiceEntryType" NOT NULL,
    "conversationId" TEXT,
    "messageId" TEXT,
    "key" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "voice_entries_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "voice_packages_messages_key" ON "voice_packages"("messages");
CREATE UNIQUE INDEX "voice_entries_key_key" ON "voice_entries"("key");
CREATE INDEX "voice_entries_userId_createdAt_idx" ON "voice_entries"("userId", "createdAt");
CREATE INDEX "voice_entries_conversationId_idx" ON "voice_entries"("conversationId");

ALTER TABLE "voice_balances" ADD CONSTRAINT "voice_balances_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "voice_entries" ADD CONSTRAINT "voice_entries_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The starting packages, confirmed 2026-12-10.
INSERT INTO "voice_packages" ("id", "messages", "pricePhp", "priceTokens") VALUES
    ('voice-pack-10', 10, 20, 100),
    ('voice-pack-30', 30, 49, 245),
    ('voice-pack-100', 100, 129, 645);
