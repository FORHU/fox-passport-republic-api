-- api#860: gear and service lines keep the rate and periods they were
-- charged for. Only adds nullable columns; existing lines keep their stored
-- amounts and read null.
-- AlterTable
ALTER TABLE "event_asset_transactions" ADD COLUMN     "billingRate" TEXT,
ADD COLUMN     "periods" INTEGER;

-- AlterTable
ALTER TABLE "event_service_transactions" ADD COLUMN     "billingRate" TEXT,
ADD COLUMN     "periods" INTEGER;
