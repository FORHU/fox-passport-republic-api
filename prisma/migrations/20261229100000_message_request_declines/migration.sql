-- A Citizen declined a Foxer's message request: that Foxer can't send them a
-- new one for a while.

-- CreateTable
CREATE TABLE "message_request_declines" (
    "foxerId" TEXT NOT NULL,
    "citizenId" TEXT NOT NULL,
    "declinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "message_request_declines_pkey" PRIMARY KEY ("foxerId","citizenId")
);

-- CreateIndex
CREATE INDEX "message_request_declines_citizenId_idx" ON "message_request_declines"("citizenId");

-- AddForeignKey
ALTER TABLE "message_request_declines" ADD CONSTRAINT "message_request_declines_foxerId_fkey" FOREIGN KEY ("foxerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "message_request_declines" ADD CONSTRAINT "message_request_declines_citizenId_fkey" FOREIGN KEY ("citizenId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
