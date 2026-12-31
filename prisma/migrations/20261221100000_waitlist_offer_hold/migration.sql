-- A spot that opened is held for the next person in line until this time (api#865).
ALTER TABLE "waitlist" ADD COLUMN "offerExpiresAt" TIMESTAMP(3);

CREATE INDEX "waitlist_offerExpiresAt_idx" ON "waitlist"("offerExpiresAt");
