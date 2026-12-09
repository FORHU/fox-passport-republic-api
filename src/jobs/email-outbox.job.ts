import cron from "node-cron";
import EmailOutboxSvc from "../modules/email-outbox/email-outbox.service";

/**
 * Every minute: send the emails waiting in the outbox (api#570). A run still
 * going when the next minute comes is not doubled up; another API instance
 * running the same job takes different rows (EmailOutboxRepo.takeDue).
 */
export function scheduleEmailOutbox() {
  let running = false;
  cron.schedule("* * * * *", async () => {
    if (running) return;
    running = true;
    try {
      await EmailOutboxSvc.runOnce();
    } catch (e) {
      console.error("Email outbox job failed", e);
    } finally {
      running = false;
    }
  });
}
