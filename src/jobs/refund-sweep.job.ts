import cron from "node-cron";
import { sendDueRefunds } from "../modules/refund/refund-outbox";
import EventEditSvc from "../modules/event-transaction/event-edit.service";

/**
 * Every 5 minutes: refunds that are owed but didn't reach Stripe, or that Stripe
 * hasn't finished, are sent or checked again (api#851). Idempotent: see
 * refund-outbox.ts. Event changes paid for but never settled (the app closed
 * and the webhook didn't get through) are applied or refunded too (api#873).
 */
export function scheduleRefundSweep() {
  cron.schedule("*/5 * * * *", () => {
    sendDueRefunds().catch((e) => console.error("Refund sweep failed", e));
    EventEditSvc.settleUnsettledPaid().catch((e) =>
      console.error("Event change sweep failed", e),
    );
  });
}
