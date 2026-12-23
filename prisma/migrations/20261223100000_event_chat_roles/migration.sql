-- An event's group chat gets its Foxers as owner and admins, an admins-only
-- mode, and a list of citizens an admin took out (api#888). Every existing
-- participant becomes a member through the default; the next sweep gives the
-- event's Foxers their role.

-- CreateEnum
CREATE TYPE "ConversationRole" AS ENUM ('owner', 'admin', 'member');

-- AlterTable
ALTER TABLE "conversation_participants" ADD COLUMN "role" "ConversationRole" NOT NULL DEFAULT 'member';

-- AlterTable
ALTER TABLE "conversations" ADD COLUMN "adminsOnly" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "event_chat_removals" (
    "bookingId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "removedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_chat_removals_pkey" PRIMARY KEY ("bookingId","userId")
);

-- AddForeignKey
ALTER TABLE "event_chat_removals" ADD CONSTRAINT "event_chat_removals_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
