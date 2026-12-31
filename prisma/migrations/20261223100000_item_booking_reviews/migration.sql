-- A citizen can review a gear or service booking made straight from its
-- listing (api#886). Only adds nullable columns: existing reviews keep their
-- event or venue booking and are not changed.
-- AlterTable
ALTER TABLE "reviews" ADD COLUMN     "assetBookingId" TEXT,
ADD COLUMN     "serviceBookingId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "reviews_assetBookingId_key" ON "reviews"("assetBookingId");

-- CreateIndex
CREATE UNIQUE INDEX "reviews_serviceBookingId_key" ON "reviews"("serviceBookingId");

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_assetBookingId_fkey" FOREIGN KEY ("assetBookingId") REFERENCES "asset_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_serviceBookingId_fkey" FOREIGN KEY ("serviceBookingId") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

