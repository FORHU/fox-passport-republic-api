import cron from "node-cron";
import BookingEditRequestSvc from "../modules/booking-edit-request/booking-edit-request.service";

/**
 * Every 5 minutes: booking changes nobody answered or paid for in time end, and
 * one that was paid without us hearing is applied (api#851). The booking itself
 * is never touched by an ending change. Idempotent.
 */
export function scheduleBookingChangeSweep() {
  cron.schedule("*/5 * * * *", () => {
    BookingEditRequestSvc.sweepLapsed().catch((e) =>
      console.error("Booking change sweep failed", e),
    );
  });
}
