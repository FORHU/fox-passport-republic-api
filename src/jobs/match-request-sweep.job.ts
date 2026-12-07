import cron from "node-cron";
import MatchRequestSvc from "../modules/match-request/match-request.service";

/**
 * Hourly: a Mayor is reminded 24 hours before their 72 hours to answer a
 * match request run out, the request expires when they do, and paid requests
 * are recorded (api#525). Idempotent. See MatchRequestSvc.sweep.
 */
export function scheduleMatchRequestSweep() {
  cron.schedule("25 * * * *", () => {
    MatchRequestSvc.sweep().catch((e) =>
      console.error("Match request sweep failed", e),
    );
  });
}
