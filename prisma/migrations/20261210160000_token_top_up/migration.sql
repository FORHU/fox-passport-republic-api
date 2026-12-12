-- Token top-up and buying voice packages (api#659).
CREATE TYPE "PurchaseKind" AS ENUM ('voice_package', 'token_pack');
CREATE TYPE "PurchaseMethod" AS ENUM ('tokens', 'card');
CREATE TYPE "PurchaseStatus" AS ENUM ('pending', 'completed', 'expired');

-- Bought Tokens, apart from earned ones: they buy voice packages only.
ALTER TABLE "passports" ADD COLUMN "purchasedCoins" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "passports" ADD CONSTRAINT "passports_purchasedCoins_not_negative" CHECK ("purchasedCoins" >= 0);

CREATE TABLE "token_packs" (
    "id" TEXT NOT NULL,
    "tokens" INTEGER NOT NULL,
    "pricePhp" DECIMAL(10,2) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "token_packs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "wallet_purchases" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "kind" "PurchaseKind" NOT NULL,
    "method" "PurchaseMethod" NOT NULL,
    "status" "PurchaseStatus" NOT NULL DEFAULT 'pending',
    "itemId" TEXT NOT NULL,
    "messages" INTEGER NOT NULL DEFAULT 0,
    "tokens" INTEGER NOT NULL DEFAULT 0,
    "pricePhp" DECIMAL(10,2),
    "boughtTokensSpent" INTEGER NOT NULL DEFAULT 0,
    "earnedTokensSpent" INTEGER NOT NULL DEFAULT 0,
    "key" TEXT NOT NULL,
    "stripeSessionId" TEXT,
    "checkoutUrl" TEXT,
    "paymentIntentId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    CONSTRAINT "wallet_purchases_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "token_packs_tokens_key" ON "token_packs"("tokens");
CREATE UNIQUE INDEX "wallet_purchases_key_key" ON "wallet_purchases"("key");
CREATE UNIQUE INDEX "wallet_purchases_stripeSessionId_key" ON "wallet_purchases"("stripeSessionId");
CREATE INDEX "wallet_purchases_userId_createdAt_idx" ON "wallet_purchases"("userId", "createdAt");

ALTER TABLE "wallet_purchases" ADD CONSTRAINT "wallet_purchases_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The starting top-ups, confirmed 2026-12-10.
INSERT INTO "token_packs" ("id", "tokens", "pricePhp") VALUES
    ('token-pack-250', 250, 50),
    ('token-pack-500', 500, 100),
    ('token-pack-1000', 1000, 200);

-- Packages start at ₱50 (decided 2026-12-10): Stripe refuses a charge under
-- $0.50, which ₱20 was.
DELETE FROM "voice_packages" WHERE "id" IN ('voice-pack-10', 'voice-pack-30', 'voice-pack-100');
INSERT INTO "voice_packages" ("id", "messages", "pricePhp", "priceTokens") VALUES
    ('voice-pack-25', 25, 50, 250),
    ('voice-pack-60', 60, 100, 500),
    ('voice-pack-130', 130, 200, 1000);
