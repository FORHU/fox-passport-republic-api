-- api#873: the sweep marks a paid change it has nothing left to do for.
ALTER TABLE "event_edit_proposals" ADD COLUMN "settleCheckedAt" TIMESTAMP(3);
