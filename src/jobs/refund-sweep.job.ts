import cron from "node-cron";
import { sendDueRefunds } from "../modules/refund/refund-outbox";
import OutsideRefundSvc from "../modules/refund/outside-refund.service";
import EventEditSvc from "../modules/event-transaction/event-edit.service";

/**
 * Every 5 minutes: refunds that are owed but didn't reach Stripe, or that Stripe
 * hasn't finished, are sent or checked again (api#851). Idempotent: see
 * refund-outbox.ts. Event changes paid for but never settled (the app closed
 * and the webhook didn't get through) are applied or refunded too (api#873).
 */
export function scheduleRefundSweep() {
  // Every hour: refunds made in Stripe's dashboard whose webhook never came
  // (api#938). Idempotent: each is recorded once by its Stripe id.
  cron.schedule("17 * * * *", () => {
    OutsideRefundSvc.importMissed().catch((e) =>
      console.error("Looking for refunds made in Stripe failed", e),
    );
  });
  cron.schedule("*/5 * * * *", () => {
    sendDueRefunds().catch((e) => console.error("Refund sweep failed", e));
    EventEditSvc.settleUnsettledPaid().catch((e) =>
      console.error("Event change sweep failed", e),
    );
  });
}
