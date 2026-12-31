import type { Prisma } from "@prisma/client";
import { prisma } from "../../utils/prisma";
import { EVENT_FOXERS } from "../event-chat/event-chat.repository";

const EVENT = {
  id: true,
  name: true,
  endAt: true,
  eventStatus: true,
  ...EVENT_FOXERS,
} satisfies Prisma.EventSelect;

export type FoxerChatEvent = Prisma.EventGetPayload<{ select: typeof EVENT }>;

export default class FoxerChatRepo {
  static findEvent(eventId: string) {
    return prisma.event.findUnique({ where: { id: eventId }, select: EVENT });
  }

  /** Side chats of the Event that are still open. */
  static countOpen(eventId: string) {
    return prisma.conversation.count({
      where: { foxerEventId: eventId, closedAt: null },
    });
  }

  static people(ids: string[]) {
    return prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, imgId: true },
    });
  }

  /** Every open side chat, with its Event's Foxers and its members. */
  static findOpen() {
    return prisma.conversation.findMany({
      where: { foxerEventId: { not: null }, closedAt: null },
      select: {
        id: true,
        foxerEvent: { select: EVENT },
        participants: { select: { userId: true, role: true } },
      },
    });
  }

  static close(id: string, at: Date) {
    return prisma.conversation.update({
      where: { id },
      data: { closedAt: at },
    });
  }

  static removeMembers(conversationId: string, userIds: string[]) {
    return prisma.conversationParticipant.deleteMany({
      where: { conversationId, userId: { in: userIds } },
    });
  }
}
