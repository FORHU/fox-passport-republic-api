-- api#609: an admin's pause on sending money, for one payout or one account.
-- Additive: one new table; nothing existing changes, and no existing row is
-- read or written. Payouts, balances and ledger rows are never touched by a
-- hold.
--
-- Down (if it has to be undone; the record of holds is lost):
--   DROP TABLE "payout_holds";

-- CreateTable
CREATE TABLE "payout_holds" (
    "id" TEXT NOT NULL,
    "payoutId" TEXT,
    "userId" TEXT,
    "reason" TEXT NOT NULL,
    "placedById" TEXT NOT NULL,
    "placedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "releasedById" TEXT,
    "releasedAt" TIMESTAMP(3),
    "releaseNote" TEXT,

    CONSTRAINT "payout_holds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payout_holds_payoutId_idx" ON "payout_holds"("payoutId");

-- CreateIndex
CREATE INDEX "payout_holds_userId_idx" ON "payout_holds"("userId");

-- AddForeignKey
ALTER TABLE "payout_holds" ADD CONSTRAINT "payout_holds_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "payouts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payout_holds" ADD CONSTRAINT "payout_holds_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payout_holds" ADD CONSTRAINT "payout_holds_placedById_fkey" FOREIGN KEY ("placedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payout_holds" ADD CONSTRAINT "payout_holds_releasedById_fkey" FOREIGN KEY ("releasedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Exactly one target: one payout, or one whole account.
ALTER TABLE "payout_holds" ADD CONSTRAINT "payout_holds_one_target_check" CHECK (
    ("payoutId" IS NOT NULL) <> ("userId" IS NOT NULL)
);

-- A release names who released it and when, together.
ALTER TABLE "payout_holds" ADD CONSTRAINT "payout_holds_release_check" CHECK (
    ("releasedAt" IS NULL) = ("releasedById" IS NULL)
);

-- At most one active hold per payout and per account. Prisma's schema can't
-- express a partial index, so it lives here only.
CREATE UNIQUE INDEX "payout_holds_one_active_per_payout" ON "payout_holds"("payoutId") WHERE "releasedAt" IS NULL AND "payoutId" IS NOT NULL;
CREATE UNIQUE INDEX "payout_holds_one_active_per_user" ON "payout_holds"("userId") WHERE "releasedAt" IS NULL AND "userId" IS NOT NULL;
