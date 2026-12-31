-- What each gear, service and direct venue booking was agreed at (api#851).
-- Only adds: no existing row or column changes. A booking made before this gets
-- its rows from its own stored totals the first time a change is asked for.

-- CreateEnum
CREATE TYPE "BookingPriceLineKind" AS ENUM ('original', 'addition', 'reduction');

-- CreateEnum
CREATE TYPE "BookingPriceLineItem" AS ENUM ('base', 'extra_guest');

-- AlterTable
ALTER TABLE "booking_edit_requests" ADD COLUMN     "priceQuote" JSONB;

-- AlterTable
ALTER TABLE "refunds" ADD COLUMN     "editRequestId" TEXT;

-- CreateTable
CREATE TABLE "booking_price_lines" (
    "id" TEXT NOT NULL,
    "assetBookingId" TEXT,
    "serviceBookingId" TEXT,
    "bookingId" TEXT,
    "editRequestId" TEXT,
    "kind" "BookingPriceLineKind" NOT NULL,
    "item" "BookingPriceLineItem" NOT NULL,
    "reversesId" TEXT,
    "units" DECIMAL(14,4) NOT NULL,
    "unitPrice" DECIMAL(12,2) NOT NULL,
    "billingRate" TEXT NOT NULL,
    "includedGuests" INTEGER,
    "itemsAmount" DECIMAL(12,2) NOT NULL,
    "discountAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "feePercent" DECIMAL(7,4) NOT NULL,
    "fixedFeeAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "platformFeeAmount" DECIMAL(12,2) NOT NULL,
    "totalAmount" DECIMAL(12,2) NOT NULL,
    "refundPercent" DECIMAL(5,2),
    "estimated" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "booking_price_lines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "booking_price_lines_assetBookingId_idx" ON "booking_price_lines"("assetBookingId");

-- CreateIndex
CREATE INDEX "booking_price_lines_serviceBookingId_idx" ON "booking_price_lines"("serviceBookingId");

-- CreateIndex
CREATE INDEX "booking_price_lines_bookingId_idx" ON "booking_price_lines"("bookingId");

-- CreateIndex
CREATE INDEX "booking_price_lines_editRequestId_idx" ON "booking_price_lines"("editRequestId");

-- CreateIndex
CREATE INDEX "booking_price_lines_reversesId_idx" ON "booking_price_lines"("reversesId");

-- CreateIndex
CREATE INDEX "refunds_editRequestId_idx" ON "refunds"("editRequestId");

-- AddForeignKey
ALTER TABLE "booking_price_lines" ADD CONSTRAINT "booking_price_lines_assetBookingId_fkey" FOREIGN KEY ("assetBookingId") REFERENCES "asset_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_price_lines" ADD CONSTRAINT "booking_price_lines_serviceBookingId_fkey" FOREIGN KEY ("serviceBookingId") REFERENCES "service_bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_price_lines" ADD CONSTRAINT "booking_price_lines_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_price_lines" ADD CONSTRAINT "booking_price_lines_editRequestId_fkey" FOREIGN KEY ("editRequestId") REFERENCES "booking_edit_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_price_lines" ADD CONSTRAINT "booking_price_lines_reversesId_fkey" FOREIGN KEY ("reversesId") REFERENCES "booking_price_lines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_editRequestId_fkey" FOREIGN KEY ("editRequestId") REFERENCES "booking_edit_requests"("id") ON DELETE SET NULL ON UPDATE CASCADE;

