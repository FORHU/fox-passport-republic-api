-- One optional video on a Venue, a Gear or Service listing and an event
-- package, beside its photos. Only adds nullable columns: nothing existing
-- gets a video, and the cover stays the first photo. Deleting the file clears
-- the link instead of the listing.

-- AlterTable
ALTER TABLE "assets" ADD COLUMN     "videoFileId" TEXT;

-- AlterTable
ALTER TABLE "services" ADD COLUMN     "videoFileId" TEXT;

-- AlterTable
ALTER TABLE "venues" ADD COLUMN     "videoFileId" TEXT;

-- AlterTable
ALTER TABLE "event_templates" ADD COLUMN     "videoFileId" TEXT;

-- AddForeignKey
ALTER TABLE "assets" ADD CONSTRAINT "assets_videoFileId_fkey" FOREIGN KEY ("videoFileId") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "services" ADD CONSTRAINT "services_videoFileId_fkey" FOREIGN KEY ("videoFileId") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "venues" ADD CONSTRAINT "venues_videoFileId_fkey" FOREIGN KEY ("videoFileId") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "event_templates" ADD CONSTRAINT "event_templates_videoFileId_fkey" FOREIGN KEY ("videoFileId") REFERENCES "files"("id") ON DELETE SET NULL ON UPDATE CASCADE;
