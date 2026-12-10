import cron from "node-cron";
import InvestmentSvc from "../modules/investment/investment.service";

/**
 * Hourly: tell each investor whose withdrawn revenue share has reached its
 * end date (api#630). Idempotent per investment. See
 * InvestmentSvc.notifyEndedShares.
 */
export function scheduleInvestmentShareEnd() {
  cron.schedule("25 * * * *", () => {
    InvestmentSvc.notifyEndedShares().catch((e) =>
      console.error("Investment share end job failed", e),
    );
  });
}
