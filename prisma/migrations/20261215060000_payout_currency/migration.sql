-- api#785: a payout is sent in the currency the client was charged in.
-- Rows not sent yet are given their real currency when they are sent; paid rows
-- keep PHP, which is what was sent.
ALTER TABLE "payouts" ADD COLUMN "currency" TEXT NOT NULL DEFAULT 'PHP';
