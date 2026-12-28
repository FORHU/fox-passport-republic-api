import cron from "node-cron";
import PayoutSvc from "../modules/payout/payout.service";

const BATCH = 50;

/**
 * Every 5 minutes: transfers Stripe never answered about are looked up or asked
 * for again, and payouts a stopped process left unsent are sent (api#934).
 * Idempotent: a payout has one open send, and a repeat uses its key.
 */
export function schedulePayoutSweep() {
  cron.schedule("*/5 * * * *", () => {
    PayoutSvc.finishSends(BATCH).catch((e) =>
      console.error("Payout sweep failed", e),
    );
    // Bookings completed without their payouts recorded (api#954).
    PayoutSvc.payMissing(BATCH).catch((e) =>
      console.error("Missing payouts couldn't be recorded", e),
    );
  });
}
