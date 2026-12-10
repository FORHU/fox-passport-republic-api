import cron from "node-cron";
import EventChatSvc from "../modules/event-chat/event-chat.service";

/**
 * Every minute: remove the chats of events that ended or were cancelled, and
 * bring the others up to date with their guest lists (api#645).
 */
export function scheduleEventChatSweep() {
  let running = false;
  cron.schedule("* * * * *", async () => {
    if (running) return;
    running = true;
    try {
      await EventChatSvc.sweep();
    } catch (e) {
      console.error("Event chat sweep failed", e);
    } finally {
      running = false;
    }
  });
}
