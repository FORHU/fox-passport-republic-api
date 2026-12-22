import cron from "node-cron";
import { sendDueRefunds } from "../modules/refund/refund-outbox";

/**
 * Every 5 minutes: refunds that are owed but didn't reach Stripe, or that Stripe
 * hasn't finished, are sent or checked again (api#851). Idempotent: see
 * refund-outbox.ts.
 */
export function scheduleRefundSweep() {
  cron.schedule("*/5 * * * *", () => {
    sendDueRefunds().catch((e) => console.error("Refund sweep failed", e));
  });
}
