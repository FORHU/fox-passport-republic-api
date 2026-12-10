import { BookingStatus, EventStatus, Prisma } from "@prisma/client";
import { io } from "../../infrastructure/socket/socket.server";
import { SOCKET_EVENTS } from "../../infrastructure/socket/socket.constants";
import { emitToUser } from "../../infrastructure/socket/socket.utils";
import { notFound } from "../../utils/errors";
import { bookingLink } from "../../utils/notification-links";
import NotificationService from "../notifications/user-notification.service";
import EventChatRepo, { type ChatBooking } from "./event-chat.repository";

/**
 * The group chat of a booked event (api#645): the citizen who booked, and the
 * guests on FoxPassport who joined or accepted their invitation. It takes
 * voice messages only, and goes when the event ends or is cancelled.
 *
 * Membership follows the guest list. `sync` makes the chat match it, so every
 * change to the list ends the same way, and `sweep` (every minute) catches
 * what no request tells us about: an event ending or being cancelled.
 */
export default class EventChatSvc {
  /** Never fails the caller: the sweep tries again. */
  static async sync(bookingId: string) {
    try {
      const booking = await EventChatRepo.find(bookingId);
      if (booking) await this.apply(booking, new Date());
    } catch (e) {
      console.error(`Group chat of booking ${bookingId} not updated`, e);
    }
  }

  static async sweep(now = new Date()) {
    for (const booking of await EventChatRepo.findToSweep(now)) {
      try {
        await this.apply(booking, now);
      } catch (e) {
        console.error(`Group chat of booking ${booking.id} not updated`, e);
      }
    }
  }

  /** "Open group chat": its id, for someone who is in it. */
  static async forBooking(bookingId: string, userId: string) {
    await this.sync(bookingId);
    const chat = (await EventChatRepo.find(bookingId))?.groupChat;
    if (!chat?.participants.some((p) => p.userId === userId)) {
      throw notFound("Group chat");
    }
    return { conversationId: chat.id };
  }

  private static async apply(booking: ChatBooking, now: Date): Promise<void> {
    const chat = booking.groupChat;
    const current = chat?.participants.map((p) => p.userId) ?? [];

    const over =
      booking.status === BookingStatus.cancelled ||
      booking.event.eventStatus === EventStatus.cancelled ||
      booking.endAt <= now;
    if (over) {
      if (!chat) return;
      await EventChatRepo.delete(chat.id);
      this.tellRemoved(chat.id, current);
      return;
    }

    const guests = booking.attendees
      .map((a) => a.userId!)
      .filter((id) => id !== booking.userId);
    // The first guest starts the chat; the host alone has nobody to talk to.
    if (!chat && guests.length === 0) return;
    const wanted = [...new Set([booking.userId, ...guests])];
    const name = booking.publicListing?.name ?? booking.event.name;

    if (!chat) {
      try {
        const made = await EventChatRepo.create(
          booking.id,
          name,
          booking.userId,
          wanted,
        );
        this.refresh(wanted);
        await this.tellBlockers(booking.id, made.id, name, wanted, wanted);
      } catch (e) {
        if (!isDuplicate(e)) throw e;
        // Someone else joined at the same moment and made it: join theirs.
        const again = await EventChatRepo.find(booking.id);
        if (again?.groupChat) await this.apply(again, now);
      }
      return;
    }

    const removed = current.filter((id) => !wanted.includes(id));
    const missing = wanted.filter((id) => !current.includes(id));
    if (removed.length === 0 && missing.length === 0) return;

    if (removed.length) {
      await EventChatRepo.remove(chat.id, removed);
      this.tellRemoved(chat.id, removed);
    }
    const added = missing.length
      ? await EventChatRepo.add(chat.id, missing)
      : [];
    this.refresh(wanted);
    if (added.length) {
      await this.tellBlockers(booking.id, chat.id, name, wanted, added);
    }
  }

  /**
   * Tells whoever blocked someone that they now share this chat with them
   * (decided 2026-12-10). The blocked person is told nothing.
   */
  private static async tellBlockers(
    bookingId: string,
    conversationId: string,
    chatName: string,
    members: string[],
    added: string[],
  ) {
    const blocks = await EventChatRepo.findBlocks(members);
    await Promise.all(
      blocks
        .filter(
          (b) => added.includes(b.blockerId) || added.includes(b.blockedId),
        )
        .map((b) =>
          NotificationService.create({
            userId: b.blockerId,
            type: "BOOKING_CHAT_BLOCKED_MEMBER",
            title: "Someone you blocked is in a group chat",
            message: `${b.blocked.name} is also in the group chat for ${chatName}.`,
            metadata: {
              link: bookingLink(bookingId),
              bookingId,
              conversationId,
            },
          }),
        ),
    );
  }

  private static refresh(userIds: string[]) {
    for (const id of userIds) {
      emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
        queryKey: ["conversations"],
      });
    }
  }

  private static tellRemoved(conversationId: string, userIds: string[]) {
    for (const id of userIds) {
      emitToUser(io, id, SOCKET_EVENTS.GROUP_REMOVED, { conversationId });
    }
    this.refresh(userIds);
  }
}

function isDuplicate(e: unknown) {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"
  );
}
