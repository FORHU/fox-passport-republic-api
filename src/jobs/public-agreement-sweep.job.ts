import cron from "node-cron";
import PublicAgreementSvc from "../modules/public-agreement/public-agreement.service";
import { publicEventsOn } from "../utils/public-events";

/**
 * Every 5 minutes, while public events are on: an owner's answer past its
 * deadline counts as a decline, a reminder goes out once, and an unpaid public
 * booking past its time to pay lapses (api#578).
 */
export function schedulePublicAgreementSweep() {
  cron.schedule("*/5 * * * *", () => {
    if (!publicEventsOn()) return;
    PublicAgreementSvc.sweep().catch((e) =>
      console.error("Public agreement sweep failed", e),
    );
  });
}
