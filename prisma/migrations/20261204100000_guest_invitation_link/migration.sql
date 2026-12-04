-- Guest invitations (api#569): additive only, every new column nullable.

-- AlterEnum
ALTER TYPE "InviteStatus" ADD VALUE 'cancelled';

-- AlterTable
ALTER TABLE "booking_attendees" ADD COLUMN     "invitationTokenHash" TEXT,
ADD COLUMN     "invitedAt" TIMESTAMP(3),
ADD COLUMN     "respondedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "booking_attendees_invitationTokenHash_key" ON "booking_attendees"("invitationTokenHash");
