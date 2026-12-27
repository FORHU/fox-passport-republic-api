-- api#859: gear charged once, whatever the quantity. Adds a value only;
-- existing one_time gear keeps being charged per unit.
ALTER TYPE "BillingRate" ADD VALUE IF NOT EXISTS 'flat';
