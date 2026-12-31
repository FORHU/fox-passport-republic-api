import { ConversationRole, EventStatus } from "@prisma/client";
import { io } from "../../infrastructure/socket/socket.server";
import { SOCKET_EVENTS } from "../../infrastructure/socket/socket.constants";
import { emitToUser } from "../../infrastructure/socket/socket.utils";
import { AppError, badRequest, forbidden, notFound } from "../../utils/errors";
import BlockRepo from "../block/block.repository";
import ConversationRepository from "../conversations/conversation.repository";
import {
  eventFoxers,
  isChatAdmin,
  type FoxerKind,
} from "../event-chat/event-chat.service";
import FoxerChatRepo, { type FoxerChatEvent } from "./foxer-chat.repository";

/**
 * Foxers-only side chats of an Event: typed groups that its Foxers start
 * whenever they want, for that Event's Foxers only (its organizer, organizer
 * team, venue and suppliers). Whoever starts one owns it and the organizer is
 * an admin; they rename it and add or take out people. It closes, read-only,
 * once the Event ends or is cancelled, and someone who stops being one of the
 * Event's Foxers leaves its side chats: both by the event chat sweep.
 */

/** How many open side chats an Event can have at once. */
export const MAX_OPEN_FOXER_CHATS = 10;
export const FOXER_CHAT_NAME_MAX = 60;

type SideChat = {
  foxerEventId: string | null;
  closedAt: Date | null;
  participants: { userId: string; role: ConversationRole }[];
};

export function isOver(event: FoxerChatEvent, now = new Date()) {
  return event.eventStatus === EventStatus.cancelled || event.endAt <= now;
}

/** A closed side chat takes no new messages. */
export function assertOpen(chat: { closedAt?: Date | null }) {
  if (chat.closedAt) {
    throw new AppError(
      "This event is over, so its Foxers chat is read-only.",
      403,
      "CHAT_CLOSED",
    );
  }
}

export default class FoxerChatSvc {
  /** The Event and its Foxers, for one of them. */
  static async eventFor(eventId: string, userId: string) {
    const event = await FoxerChatRepo.findEvent(eventId);
    if (!event) throw notFound("Event");
    const foxers = eventFoxers(event);
    if (!foxers.has(userId)) {
      throw forbidden(
        "Only this event's Foxers can do this.",
        "NOT_EVENT_FOXER",
      );
    }
    return { event, foxers };
  }

  /** The Event's Foxers, for the picker of a new side chat. */
  static async foxersOf(eventId: string, userId: string) {
    const { foxers } = await this.eventFor(eventId, userId);
    const people = await FoxerChatRepo.people([...foxers.keys()]);
    return people
      .map((p) => ({ ...p, kinds: foxers.get(p.id) as FoxerKind[] }))
      .sort((a, b) => {
        const lead =
          +b.kinds.includes("organizer") - +a.kinds.includes("organizer");
        return lead || a.name.localeCompare(b.name);
      });
  }

  /**
   * Who a new side chat starts with: its creator as owner, the organizer as
   * an admin, the rest as members. Every one of them must be the Event's
   * Foxer, with no block between them and the creator.
   */
  static async newChatMembers(
    eventId: string,
    creatorId: string,
    memberIds: string[],
  ) {
    const { event, foxers } = await this.eventFor(eventId, creatorId);
    if (isOver(event)) {
      throw badRequest("This event is over.", "EVENT_OVER");
    }
    if ((await FoxerChatRepo.countOpen(eventId)) >= MAX_OPEN_FOXER_CHATS) {
      throw badRequest(
        `An event can have ${MAX_OPEN_FOXER_CHATS} Foxers chats at once.`,
        "FOXER_CHATS_LIMIT",
      );
    }
    const others = [...new Set(memberIds)].filter((id) => id !== creatorId);
    if (!others.length) {
      throw badRequest("Pick at least one other Foxer.", "FOXER_CHAT_EMPTY");
    }
    await this.assertMayJoin(foxers, creatorId, others);

    const members = new Map<string, ConversationRole>();
    for (const id of others) members.set(id, ConversationRole.member);
    members.set(event.organizerId, ConversationRole.admin);
    members.set(creatorId, ConversationRole.owner);
    return { event, members };
  }

  /** Its owner and admins rename it and add or take out people. */
  static assertMayManage(chat: SideChat, userId: string) {
    const me = chat.participants.find((p) => p.userId === userId);
    if (!isChatAdmin(me?.role)) {
      throw forbidden(
        "Only whoever started this chat and the event's organizer can change it.",
        "FOXER_CHAT_MANAGE",
      );
    }
  }

  /** Adding people: they must be the Event's Foxers. */
  static async assertMayAdd(chat: SideChat, userId: string, ids: string[]) {
    assertOpen(chat);
    this.assertMayManage(chat, userId);
    const { foxers } = await this.eventFor(chat.foxerEventId!, userId);
    await this.assertMayJoin(foxers, userId, ids);
  }

  private static async assertMayJoin(
    foxers: Map<string, FoxerKind[]>,
    userId: string,
    ids: string[],
  ) {
    if (ids.some((id) => !foxers.has(id))) {
      throw forbidden(
        "Only this event's Foxers can be in its Foxers chats.",
        "FOXER_CHAT_MEMBERS",
      );
    }
    const blocked = await BlockRepo.getBlockedEitherWayIds(userId);
    if (ids.some((id) => blocked.includes(id))) {
      throw forbidden("You can't add one of these people.", "GROUP_BLOCKED");
    }
  }

  /**
   * Every minute, with the event chats: closes the side chats of Events that
   * are over, and takes out of the others whoever is no longer one of their
   * Event's Foxers. Never fails the sweep: the next one tries again.
   */
  static async sweep(now = new Date()) {
    for (const chat of await FoxerChatRepo.findOpen()) {
      try {
        const event = chat.foxerEvent;
        if (!event) continue;
        const members = chat.participants.map((p) => p.userId);
        if (isOver(event, now)) {
          await FoxerChatRepo.close(chat.id, now);
          await this.notice(
            chat.id,
            event.organizerId,
            members,
            "The event is over. This chat is now read-only.",
          );
          continue;
        }
        const foxers = eventFoxers(event);
        const gone = members.filter((id) => !foxers.has(id));
        if (!gone.length) continue;
        await FoxerChatRepo.removeMembers(chat.id, gone);
        for (const id of gone) {
          emitToUser(io, id, SOCKET_EVENTS.GROUP_REMOVED, {
            conversationId: chat.id,
          });
          emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
            queryKey: ["conversations"],
          });
        }
        const people = await FoxerChatRepo.people(gone);
        await this.notice(
          chat.id,
          event.organizerId,
          members.filter((id) => !gone.includes(id)),
          `${people.map((p) => p.name).join(", ")} left the event's team`,
        );
      } catch (e) {
        console.error(`Foxers chat ${chat.id} not updated`, e);
      }
    }
  }

  private static async notice(
    conversationId: string,
    senderId: string,
    memberIds: string[],
    content: string,
  ) {
    const message = await ConversationRepository.createSystemMessage(
      conversationId,
      senderId,
      content,
    );
    await ConversationRepository.touchLastMessage(conversationId, new Date());
    for (const id of memberIds) {
      emitToUser(io, id, SOCKET_EVENTS.NEW_MESSAGE, message);
      emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
        queryKey: ["conversations"],
      });
    }
  }
}
