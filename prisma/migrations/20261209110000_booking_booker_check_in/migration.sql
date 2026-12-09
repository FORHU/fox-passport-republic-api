-- The booker's own door check-in by personal code (api#605): additive, nullable.

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "bookerCheckedInAt" TIMESTAMP(3);
