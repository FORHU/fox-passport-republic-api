-- When a refund taken off an owner's payout was shared with the investors in
-- the same money (api#937). Settled rows were taken off the owner alone and
-- stay as they are.
ALTER TABLE "payout_deductions" ADD COLUMN "sharedAt" TIMESTAMP(3);
