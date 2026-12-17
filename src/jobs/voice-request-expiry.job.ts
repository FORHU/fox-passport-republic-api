import cron from "node-cron";
import VoiceRequestService from "../modules/voice-requests/voice-request.service";

/**
 * Every 15 minutes: a voice request nobody answered in 48 hours expires and
 * its Tokens go back (api#810). Idempotent.
 */
export function scheduleVoiceRequestExpiry() {
  cron.schedule("*/15 * * * *", () => {
    VoiceRequestService.sweep().catch((e) =>
      console.error("Voice request expiry failed", e),
    );
  });
}
