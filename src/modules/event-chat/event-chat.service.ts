import {
  BookingStatus,
  ConversationRole,
  EventStatus,
  Prisma,
} from "@prisma/client";
import { io } from "../../infrastructure/socket/socket.server";
import { SOCKET_EVENTS } from "../../infrastructure/socket/socket.constants";
import { emitToUser } from "../../infrastructure/socket/socket.utils";
import { badRequest, forbidden, notFound } from "../../utils/errors";
import { bookingLink } from "../../utils/notification-links";
import NotificationService from "../notifications/user-notification.service";
import EventChatRepo, {
  type ChatBooking,
  type EventFoxers,
} from "./event-chat.repository";

/**
 * The group chat of a booked event (api#645): the citizen who booked, and the
 * guests on FoxPassport who joined or accepted their invitation. It takes
 * voice messages only, and goes when the event ends or is cancelled.
 *
 * It is there from the moment the event is booked (api#877): a confirmed
 * booking has it with the host alone, and each guest is added as they join
 * or accept. An unpaid booking has none until a guest accepts, so a checkout
 * left unfinished leaves no chat behind.
 *
 * Its Foxers run it (api#888): the event's organizer is its owner; the
 * organizer team, the venue and the suppliers on the event are admins. They
 * can type, send photos, pin, delete any message, take a citizen out and let
 * only admins send. Citizens are members and send voice messages.
 *
 * shortcut: a Foxer joining or leaving the event (team, supplier lines)
 * reaches the chat on the next sweep (within a minute); call `sync` from the
 * appointment and transaction services if that is ever too slow.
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
    for (const booking of await EventChatRepo.findToSweep(
      now,
      BOOKED_STATUSES,
    )) {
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

  /**
   * An admin takes a citizen out of the chat (api#888). They stay on the guest
   * list and are not put back by the next sync.
   */
  static async removeCitizen(
    bookingId: string,
    adminId: string,
    targetId: string,
  ) {
    const booking = await EventChatRepo.find(bookingId);
    const people = booking?.groupChat?.participants ?? [];
    const roleOf = (id: string) => people.find((p) => p.userId === id)?.role;
    if (!booking || !isChatAdmin(roleOf(adminId))) {
      throw forbidden("Only the event's Foxers can take someone out.");
    }
    if (roleOf(targetId) !== ConversationRole.member) {
      throw badRequest("Only a citizen going to the event can be taken out.");
    }
    if (targetId === booking.userId) {
      throw badRequest("The citizen who booked stays in their event's chat.");
    }
    await EventChatRepo.addRemoval(bookingId, targetId, adminId);
    const again = await EventChatRepo.find(bookingId);
    if (again) await this.apply(again, new Date());
    return { success: true as const };
  }

  private static async apply(booking: ChatBooking, now: Date): Promise<void> {
    const chat = booking.groupChat;
    const current = new Map(
      (chat?.participants ?? []).map((p) => [p.userId, p.role]),
    );

    const over =
      booking.status === BookingStatus.cancelled ||
      booking.event.eventStatus === EventStatus.cancelled ||
      booking.endAt <= now;
    if (over) {
      if (!chat) return;
      await EventChatRepo.delete(chat.id);
      this.tellRemoved(chat.id, [...current.keys()]);
      return;
    }

    const guests = booking.attendees
      .map((a) => a.userId!)
      .filter((id) => id !== booking.userId);
    // Booked, the event has its chat even before anyone else is in it.
    if (!chat && guests.length === 0 && !isBooked(booking.status)) return;
    const wanted = chatMembers(booking);
    const ids = [...wanted.keys()];
    const name = booking.publicListing?.name ?? booking.event.name;

    if (!chat) {
      try {
        const made = await EventChatRepo.create(
          booking.id,
          name,
          booking.event.organizerId,
          wanted,
        );
        this.refresh(ids);
        await this.tellBlockers(booking.id, made.id, name, ids, ids);
      } catch (e) {
        if (!isDuplicate(e)) throw e;
        // Someone else joined at the same moment and made it: join theirs.
        const again = await EventChatRepo.find(booking.id);
        if (again?.groupChat) await this.apply(again, now);
      }
      return;
    }

    const removed = [...current.keys()].filter((id) => !wanted.has(id));
    const missing = [...wanted].filter(([id]) => !current.has(id));
    const changed = [...wanted].filter(
      ([id, role]) => current.has(id) && current.get(id) !== role,
    );
    if (!removed.length && !missing.length && !changed.length) return;

    if (removed.length) {
      await EventChatRepo.remove(chat.id, removed);
      this.tellRemoved(chat.id, removed);
    }
    for (const [id, role] of changed) {
      await EventChatRepo.setRole(chat.id, id, role);
    }
    const added = missing.length
      ? await EventChatRepo.add(chat.id, missing)
      : [];
    this.refresh(ids);
    if (added.length) {
      await this.tellBlockers(booking.id, chat.id, name, ids, added);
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

/** Paid for (or free) and not over: the event is on. */
export const BOOKED_STATUSES: BookingStatus[] = [
  BookingStatus.confirmed,
  BookingStatus.active,
];

function isBooked(status: BookingStatus) {
  return BOOKED_STATUSES.includes(status);
}

/** Owner and admins: the event's Foxers. */
export function isChatAdmin(role: ConversationRole | null | undefined) {
  return role === ConversationRole.owner || role === ConversationRole.admin;
}

/**
 * Who belongs in the chat, with their role: the citizens going (minus those
 * an admin took out) as members, the event's team, venue and suppliers as
 * admins, its organizer as owner. A Foxer's role wins over a citizen's.
 */
function chatMembers(b: ChatBooking): Map<string, ConversationRole> {
  const out = new Set(b.chatRemovals.map((r) => r.userId));
  const roles = new Map<string, ConversationRole>();
  for (const id of [b.userId, ...b.attendees.map((a) => a.userId!)]) {
    if (!out.has(id)) roles.set(id, ConversationRole.member);
  }
  for (const [id, kinds] of eventFoxers(b.event)) {
    roles.set(
      id,
      kinds.includes("organizer")
        ? ConversationRole.owner
        : ConversationRole.admin,
    );
  }
  return roles;
}

/** What makes someone one of an Event's Foxers. */
export type FoxerKind = "organizer" | "team" | "venue" | "service" | "asset";

/** An Event's Foxers, each with what they are on it. */
export function eventFoxers(e: EventFoxers): Map<string, FoxerKind[]> {
  const out = new Map<string, FoxerKind[]>();
  const add = (id: string, kind: FoxerKind) => {
    const kinds = out.get(id) ?? [];
    if (!kinds.includes(kind)) kinds.push(kind);
    out.set(id, kinds);
  };
  add(e.organizerId, "organizer");
  for (const a of e.appointments) add(a.userId, "team");
  for (const t of e.venueTransactions) add(t.providerId, "venue");
  for (const t of e.serviceTransactions) add(t.providerId, "service");
  for (const t of e.assetTransactions) add(t.providerId, "asset");
  return out;
}

function isDuplicate(e: unknown) {
  return (
    e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002"
  );
}
