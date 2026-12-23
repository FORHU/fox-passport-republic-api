import {
  BookingStatus,
  EventStatus,
  InviteStatus,
  Prisma,
} from "@prisma/client";
import { prisma } from "../../utils/prisma";

const SELECT = {
  id: true,
  userId: true,
  status: true,
  endAt: true,
  event: { select: { name: true, eventStatus: true } },
  publicListing: { select: { name: true } },
  attendees: {
    where: { inviteStatus: InviteStatus.accepted, userId: { not: null } },
    select: { userId: true },
  },
  groupChat: {
    select: { id: true, participants: { select: { userId: true } } },
  },
} satisfies Prisma.BookingSelect;

export type ChatBooking = Prisma.BookingGetPayload<{ select: typeof SELECT }>;

export default class EventChatRepo {
  static find(bookingId: string) {
    return prisma.booking.findUnique({
      where: { id: bookingId },
      select: SELECT,
    });
  }

  /**
   * Every booking whose chat may need work: those with a chat, and those still
   * to come with no chat yet that should have one: booked (api#877), or with
   * a guest on FoxPassport.
   */
  static findToSweep(now: Date, booked: BookingStatus[]) {
    const upcoming = {
      groupChat: { is: null },
      endAt: { gt: now },
      event: { eventStatus: { not: EventStatus.cancelled } },
    } satisfies Prisma.BookingWhereInput;
    return prisma.booking.findMany({
      where: {
        OR: [
          { groupChat: { isNot: null } },
          { ...upcoming, status: { in: booked } },
          {
            ...upcoming,
            status: { not: BookingStatus.cancelled },
            attendees: {
              some: {
                inviteStatus: InviteStatus.accepted,
                userId: { not: null },
              },
            },
          },
        ],
      },
      select: SELECT,
    });
  }

  /** Throws P2002 when another request made this booking's chat first. */
  static create(
    bookingId: string,
    name: string,
    hostId: string,
    userIds: string[],
  ) {
    return prisma.conversation.create({
      data: {
        isGroup: true,
        bookingId,
        name,
        initiatorId: hostId,
        status: "accepted",
        participants: { create: userIds.map((userId) => ({ userId })) },
      },
      select: { id: true },
    });
  }

  /** Returns only those who weren't in it already. */
  static async add(conversationId: string, userIds: string[]) {
    const rows = await prisma.conversationParticipant.createManyAndReturn({
      data: userIds.map((userId) => ({ conversationId, userId })),
      skipDuplicates: true,
      select: { userId: true },
    });
    return rows.map((r) => r.userId);
  }

  static remove(conversationId: string, userIds: string[]) {
    return prisma.conversationParticipant.deleteMany({
      where: { conversationId, userId: { in: userIds } },
    });
  }

  static delete(conversationId: string) {
    return prisma.conversation.deleteMany({ where: { id: conversationId } });
  }

  /** The blocks between any two of these people. */
  static findBlocks(userIds: string[]) {
    return prisma.block.findMany({
      where: { blockerId: { in: userIds }, blockedId: { in: userIds } },
      select: {
        blockerId: true,
        blockedId: true,
        blocked: { select: { name: true } },
      },
    });
  }
}
