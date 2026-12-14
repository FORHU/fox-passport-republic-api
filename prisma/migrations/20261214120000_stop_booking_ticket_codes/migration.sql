-- api#632: no new booking gets a ticket code; the door scans the personal QR.
-- Existing codes stay (they still check in) until the column is dropped.
ALTER TABLE "bookings" ALTER COLUMN "ticketCode" DROP DEFAULT;
