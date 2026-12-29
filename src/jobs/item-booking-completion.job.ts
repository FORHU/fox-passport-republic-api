import { autoCompleteFrom } from "../utils/automatic-completion";
import cron from "node-cron";
import AssetBookingSvc from "../modules/asset-booking/asset-booking.service";
import ServiceBookingSvc from "../modules/service-booking/service-booking.service";

const BATCH = 50;

/**
 * Every 15 minutes: completes gear and service bookings that are due and
 * starts their payouts (api#984): 72 hours after they end or the customer
 * confirms them, whichever is later, unless a problem was reported.
 * Only those that end from the date in `autoCompleteFrom`. Idempotent: each completes in one guarded write.
 */
export function scheduleItemBookingCompletion() {
  if (!autoCompleteFrom()) {
    console.warn(
      "Bookings don't complete by themselves: AUTO_COMPLETE_BOOKINGS_ENDING_FROM isn't set",
    );
  }
  cron.schedule("*/15 * * * *", () => {
    const from = autoCompleteFrom();
    if (!from) return;
    AssetBookingSvc.completeOver(new Date(), BATCH, from).catch((e) =>
      console.error("Gear booking completion sweep failed", e),
    );
    ServiceBookingSvc.completeOver(new Date(), BATCH, from).catch((e) =>
      console.error("Service booking completion sweep failed", e),
    );
  });
}
