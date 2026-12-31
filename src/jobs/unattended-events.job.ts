import BookingSvc from "../modules/booking/booking.service";
import { autoCompleteFrom } from "../utils/automatic-completion";
import cron from "node-cron";
import EventRequestSvc from "../modules/event-request/event-request.service";

/**
 * Daily at 01:00: flag Events that ended with bookings and nobody checked in,
 * for a person to settle. Flagging only - no status change. See
 * EventRequestSvc.flagUnattendedPast. Hourly: complete the ones nobody settled
 * in 7 days (api#1000).
 */
export function scheduleUnattendedEventsSweep() {
  cron.schedule("0 1 * * *", () => {
    EventRequestSvc.flagUnattendedPast().catch((e) =>
      console.error("Unattended events sweep failed", e),
    );
  });
  cron.schedule("20 * * * *", () => {
    const from = autoCompleteFrom();
    if (!from) return;
    BookingSvc.completeUnattended(new Date(), from).catch((e) =>
      console.error("Unattended events completion failed", e),
    );
  });
}
