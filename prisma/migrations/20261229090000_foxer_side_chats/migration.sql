-- Foxers-only side chats of an Event: a typed group open to that Event's
-- Foxers only, closed (read-only) once the Event ends or is cancelled.

-- AlterTable
ALTER TABLE "conversations" ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "foxerEventId" TEXT;

-- CreateIndex
CREATE INDEX "conversations_foxerEventId_idx" ON "conversations"("foxerEventId");

-- AddForeignKey
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_foxerEventId_fkey" FOREIGN KEY ("foxerEventId") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;
