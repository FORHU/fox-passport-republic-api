import cron from "node-cron";
import EventChatSvc from "../modules/event-chat/event-chat.service";
import FoxerChatSvc from "../modules/foxer-chat/foxer-chat.service";

/**
 * Every minute: remove the chats of events that ended or were cancelled, and
 * bring the others up to date with their guest lists (api#645). Then close
 * the Foxers-only side chats of those events, and take out of the rest whoever
 * is no longer one of their event's Foxers.
 */
export function scheduleEventChatSweep() {
  let running = false;
  cron.schedule("* * * * *", async () => {
    if (running) return;
    running = true;
    try {
      await EventChatSvc.sweep();
      await FoxerChatSvc.sweep();
    } catch (e) {
      console.error("Event chat sweep failed", e);
    } finally {
      running = false;
    }
  });
}
