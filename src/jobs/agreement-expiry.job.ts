import cron from "node-cron";
import AgreementSvc from "../modules/agreement/agreement.service";

/**
 * Hourly: agreements past their end date or their signing deadline are closed
 * (api#942). Idempotent. See AgreementSvc.closeDue.
 */
export function scheduleAgreementExpiry() {
  cron.schedule("40 * * * *", () => {
    AgreementSvc.closeDue().catch((e) =>
      console.error("Agreement expiry job failed", e),
    );
  });
}
