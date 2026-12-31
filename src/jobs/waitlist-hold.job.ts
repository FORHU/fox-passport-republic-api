import cron from "node-cron";
import WaitlistSvc from "../modules/waitlist/waitlist.service";

/**
 * Every 5 minutes: spots held for the waitlist that ran out pass to the next
 * person, and spots freed in any way are held for whoever is next in line
 * (api#865). See WaitlistSvc.sweep.
 */
export function scheduleWaitlistHoldSweep() {
  cron.schedule("*/5 * * * *", () => {
    WaitlistSvc.sweep().catch((e) =>
      console.error("Waitlist hold sweep failed", e),
    );
  });
}
