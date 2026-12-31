import cron from "node-cron";
import StripeLedgerSvc from "../modules/stripe-ledger/stripe-ledger.service";

/** Every hour: copies the new movements of our Stripe balance. Reads only. */
export function scheduleStripeLedgerImport() {
  cron.schedule("17 * * * *", () => {
    StripeLedgerSvc.importNew().catch((e) =>
      console.error("Stripe's movements couldn't be copied", e),
    );
  });
}
