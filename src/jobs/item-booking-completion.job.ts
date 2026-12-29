import cron from "node-cron";
import AssetBookingSvc from "../modules/asset-booking/asset-booking.service";
import ServiceBookingSvc from "../modules/service-booking/service-booking.service";

const BATCH = 50;

/**
 * Every 15 minutes: completes gear and service bookings that are due and
 * starts their payouts (api#984). Confirmed by the customer and over:
 * completed. Never confirmed: completed 72 hours after it ended, unless a
 * problem was reported. Idempotent: each completes in one guarded write.
 */
export function scheduleItemBookingCompletion() {
  cron.schedule("*/15 * * * *", () => {
    AssetBookingSvc.completeOver(new Date(), BATCH).catch((e) =>
      console.error("Gear booking completion sweep failed", e),
    );
    ServiceBookingSvc.completeOver(new Date(), BATCH).catch((e) =>
      console.error("Service booking completion sweep failed", e),
    );
  });
}
