import cron from "node-cron";
import AgreementSvc from "../modules/agreement/agreement.service";

/**
 * Hourly: agreements past their end date become expired (api#942).
 * Idempotent. See AgreementSvc.expireDue.
 */
export function scheduleAgreementExpiry() {
  cron.schedule("40 * * * *", () => {
    AgreementSvc.expireDue().catch((e) =>
      console.error("Agreement expiry job failed", e),
    );
  });
}
