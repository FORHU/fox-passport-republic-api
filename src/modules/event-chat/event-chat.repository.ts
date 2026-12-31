import {
  AppointmentKind,
  AppointmentStatus,
  BookingStatus,
  ConversationRole,
  EventStatus,
  InviteStatus,
  Prisma,
  TransactionStatus,
} from "@prisma/client";
import { prisma } from "../../utils/prisma";

/** A supplier line that is on: approved and part of the package. */
const SUPPLYING = {
  status: TransactionStatus.approved,
  included: true,
} as const;

/**
 * An Event's Foxers (api#888): its organizer, its organizer team, and the
 * venue and suppliers whose lines are on. They run its group chats and are
 * the only people in its Foxers-only side chats.
 */
export const EVENT_FOXERS = {
  organizerId: true,
  appointments: {
    where: {
      kind: AppointmentKind.organizer,
      status: AppointmentStatus.active,
    },
    select: { userId: true },
  },
  venueTransactions: { where: SUPPLYING, select: { providerId: true } },
  serviceTransactions: { where: SUPPLYING, select: { providerId: true } },
  assetTransactions: { where: SUPPLYING, select: { providerId: true } },
} satisfies Prisma.EventSelect;

export type EventFoxers = Prisma.EventGetPayload<{
  select: typeof EVENT_FOXERS;
}>;

const SELECT = {
  id: true,
  userId: true,
  status: true,
  endAt: true,
  event: {
    select: {
      name: true,
      eventStatus: true,
      // Its Foxers, who run the chat (api#888).
      ...EVENT_FOXERS,
    },
  },
  chatRemovals: { select: { userId: true } },
  publicListing: { select: { name: true } },
  attendees: {
    where: { inviteStatus: InviteStatus.accepted, userId: { not: null } },
    select: { userId: true },
  },
  groupChat: {
    select: {
      id: true,
      participants: { select: { userId: true, role: true } },
    },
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
    ownerId: string,
    members: Map<string, ConversationRole>,
  ) {
    return prisma.conversation.create({
      data: {
        isGroup: true,
        bookingId,
        name,
        initiatorId: ownerId,
        status: "accepted",
        participants: {
          create: [...members].map(([userId, role]) => ({ userId, role })),
        },
      },
      select: { id: true },
    });
  }

  /** Returns only those who weren't in it already. */
  static async add(
    conversationId: string,
    members: [userId: string, role: ConversationRole][],
  ) {
    const rows = await prisma.conversationParticipant.createManyAndReturn({
      data: members.map(([userId, role]) => ({ conversationId, userId, role })),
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

  static setRole(
    conversationId: string,
    userId: string,
    role: ConversationRole,
  ) {
    return prisma.conversationParticipant.update({
      where: { conversationId_userId: { conversationId, userId } },
      data: { role },
    });
  }

  /** Keeps a citizen an admin took out from being added back (api#888). */
  static addRemoval(bookingId: string, userId: string, removedById: string) {
    return prisma.eventChatRemoval.upsert({
      where: { bookingId_userId: { bookingId, userId } },
      create: { bookingId, userId, removedById },
      update: {},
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
