import S3Svc from "../s3/s3.service";
import VoiceService from "../voice/voice.service";
import { isFoxer } from "../../utils/foxers";
import { convertVoice } from "../../utils/voice";
import { AppError, notFound } from "../../utils/errors";
import { prisma } from "../../utils/prisma";
import BlockRepo from "../block/block.repository";
import ConversationRepository from "./conversation.repository";
import {
  MESSAGES_WHILE_PENDING,
  declinedLately,
  recordDecline,
  startsAsRequest,
} from "./message-request";
import VoiceRequestRepo from "../voice-requests/voice-request.repository";
import AppointmentAccess from "../appointment/appointment.access";
import EventChatSvc, { isChatAdmin } from "../event-chat/event-chat.service";
import FoxerChatSvc, { assertOpen } from "../foxer-chat/foxer-chat.service";
import { InviteStatus } from "@prisma/client";
import type {
  ConversationRole,
  InboxCounterpart,
  RoleType,
  SystemRole,
} from "@prisma/client";
import type { AppointmentPermission } from "../../types/permissions";
import {
  CreateGroupInput,
  SendMessageInput,
  StartConversationInput,
} from "./conversation.types";
import { io } from "../../infrastructure/socket/socket.server";
import { emitToUser } from "../../infrastructure/socket/socket.utils";
import { SOCKET_EVENTS } from "../../infrastructure/socket/socket.constants";
import {
  notifyMessageRequest,
  notifyMessageRequestAccepted,
  notifyGroupMention,
} from "../notifications/message-notification";

/**
 * Whether a conversation is a Shared Inbox thread, and if so which Venue or
 * Event it belongs to and which permission answers it: `venue:reply` for a
 * Venue; for an Event, `event:message-attendees` when it is with a guest and
 * `event:message-suppliers` when it is with a Supplier (ADR 0005).
 */
function inboxOf(c: {
  inboxVenueId?: string | null;
  inboxEventId?: string | null;
  inboxWith?: InboxCounterpart | null;
}): {
  target: { venueId: string } | { eventId: string };
  permission: AppointmentPermission;
} | null {
  if (c.inboxVenueId) {
    return { target: { venueId: c.inboxVenueId }, permission: "venue:reply" };
  }
  if (c.inboxEventId) {
    return {
      target: { eventId: c.inboxEventId },
      permission:
        c.inboxWith === "supplier"
          ? "event:message-suppliers"
          : "event:message-attendees",
    };
  }
  return null;
}

// Sorting the pair means the same two users always land on the same row
// regardless of who started the conversation, so the @@unique([userAId,
// userBId]) constraint can double as "get or create" instead of needing an
// OR'd lookup plus a race-prone create.
function canonicalPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

// Group chat has no username field to key off of like the feed's
// @handle mentions do — it matches literal display names instead, longest
// first so "John Smith" wins over "John", same rule the frontend's
// renderNamedMentions uses to render them as links in the first place.
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function notifyGroupMentions(
  content: string,
  senderId: string,
  senderName: string,
  conversation: { id: string; name: string | null },
  memberIds: string[],
) {
  const others = memberIds.filter((id) => id !== senderId);
  if (others.length === 0) return;

  const members = await prisma.user.findMany({
    where: { id: { in: others } },
    select: { id: true, name: true },
  });
  const byName = new Map(members.map((m) => [m.name, m.id]));
  const sortedNames = [...byName.keys()].sort((a, b) => b.length - a.length);
  if (sortedNames.length === 0) return;

  const pattern = new RegExp(
    `@(${sortedNames.map(escapeRegExp).join("|")})\\b`,
    "g",
  );
  const mentionedIds = new Set(
    [...content.matchAll(pattern)].map((m) => byName.get(m[1])!),
  );
  if (mentionedIds.size === 0) return;

  const groupName = conversation.name ?? "a group chat";
  for (const userId of mentionedIds) {
    notifyGroupMention({
      targetUserId: userId,
      mentionerName: senderName,
      conversationId: conversation.id,
      groupName,
    });
  }
}

const GROUP_VOICE_ONLY = "This group chat takes voice messages only.";
const CITIZEN_VOICE_ONLY = "Chats between citizens take voice messages only.";

/** One side of a private chat, as the list query reads it. */
type ChatPerson = {
  id: string;
  name: string;
  imgId: string | null;
  roleType?: RoleType[];
  systemRole?: SystemRole;
};

/** The other side without `systemRole`, which is nobody else's business. */
function publicPerson(person: ChatPerson | null | undefined) {
  if (!person) return person;
  const { systemRole: _, ...rest } = person;
  return rest;
}

/**
 * Whether a conversation takes voice messages only: an event's group chat
 * (api#645), or a private chat between two citizens (api#657). Checked each
 * time, so a chat turns typed once either side becomes a Foxer.
 */
async function voiceOnlyReason(conversation: {
  bookingId: string | null;
  isGroup: boolean;
  userAId: string | null;
  userBId: string | null;
}) {
  if (conversation.bookingId) return GROUP_VOICE_ONLY;
  const { isGroup, userAId, userBId } = conversation;
  if (isGroup || !userAId || !userBId) return null;
  const people = await prisma.user.findMany({
    where: { id: { in: [userAId, userBId] } },
    select: { roleType: true, systemRole: true },
  });
  return people.some(isFoxer) ? null : CITIZEN_VOICE_ONLY;
}

function voiceOnly(reason: string) {
  return new AppError(reason, 403, "VOICE_ONLY");
}

/** One of the Foxers who run an event's group chat (api#888). */
function isEventChatAdmin(
  conversation: {
    bookingId: string | null;
    participants: { userId: string; role: ConversationRole }[];
  },
  userId: string,
) {
  if (!conversation.bookingId) return false;
  const me = conversation.participants.find((p) => p.userId === userId);
  return isChatAdmin(me?.role);
}

/**
 * Why this sender may not type here, or null. An event's group chat is voice
 * only for its citizens; its Foxers type and send photos too (api#888).
 */
async function typingRefusal(
  conversation: Parameters<typeof voiceOnlyReason>[0] &
    Parameters<typeof isEventChatAdmin>[0],
  senderId: string,
) {
  const reason = await voiceOnlyReason(conversation);
  if (reason === GROUP_VOICE_ONLY && isEventChatAdmin(conversation, senderId)) {
    return null;
  }
  return reason;
}

/** With "only admins can send" on, a citizen sends nothing (api#888). */
function assertMaySend(
  conversation: Parameters<typeof isEventChatAdmin>[0] & {
    adminsOnly: boolean;
    closedAt?: Date | null;
  },
  senderId: string,
) {
  assertOpen(conversation);
  if (conversation.adminsOnly && !isEventChatAdmin(conversation, senderId)) {
    throw new AppError(
      "Only the event's Foxers can send right now.",
      403,
      "CHAT_ADMINS_ONLY",
    );
  }
}

/**
 * In a group outside an event, only Foxers send. #987 keeps citizens out of
 * new ones; a citizen still in one made before can read it and leave, but
 * not send (api#657). Checked at each send, so someone who becomes a Foxer
 * sends again. An event's side chat has its own members, the event's Foxers,
 * who may be on its team without a Foxer role.
 */
async function assertFoxerMayPost(
  conversation: {
    isGroup: boolean;
    bookingId: string | null;
    foxerEventId: string | null;
  },
  senderId: string,
) {
  if (
    !conversation.isGroup ||
    conversation.bookingId ||
    conversation.foxerEventId
  ) {
    return;
  }
  const sender = await prisma.user.findUnique({
    where: { id: senderId },
    select: { roleType: true, systemRole: true },
  });
  if (sender && isFoxer(sender)) return;
  throw new AppError(
    "Group chats are for Foxers now. You can still read this chat or leave it.",
    403,
    "GROUP_FOXERS_ONLY",
  );
}

/**
 * A group outside an event is typed, so it is for Foxers only: a group with a
 * citizen in it would get around the voice-only rule between citizens
 * (api#657). Whoever starts or adds to one must be a Foxer, and so must the
 * people they bring in, with no block between them either way.
 */
async function assertFoxerGroup(requesterId: string, userIds: string[]) {
  const ids = [...new Set([requesterId, ...userIds])];
  const people = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, roleType: true, systemRole: true },
  });
  if (people.length !== ids.length) throw notFound("User");
  if (!people.every(isFoxer)) {
    throw new AppError(
      "Only Foxers can be in a group chat.",
      403,
      "GROUP_FOXERS_ONLY",
    );
  }
  const blocked = await BlockRepo.getBlockedEitherWayIds(requesterId);
  if (userIds.some((id) => blocked.includes(id))) {
    throw new AppError(
      "You can't add one of these people.",
      403,
      "GROUP_BLOCKED",
    );
  }
}

function assertNotEventChat({ bookingId }: { bookingId: string | null }) {
  if (bookingId) {
    throw new AppError(
      "This chat follows the event's guest list.",
      403,
      "EVENT_CHAT",
    );
  }
}

export default class ConversationService {
  // Whether a booking/match relationship exists between the two, independent
  // of any conversation already open between them (see canMessage below for
  // the version that also accounts for an existing thread).
  static async hasMessagingRelationship(a: string, b: string) {
    const [rule1, rule2, rule3] = await Promise.all([
      // Rule 1: citizen <-> the event organizer (Event Foxer) on a booking.
      prisma.booking.findFirst({
        where: {
          OR: [
            { userId: a, event: { organizerId: b } },
            { userId: b, event: { organizerId: a } },
          ],
        },
        select: { id: true },
      }),
      // Rule 2: Foxer <-> Foxer, matched together on an event template
      // (venue/asset/service provider matched onto an Event Foxer's template).
      prisma.eventTemplate.findFirst({
        where: {
          OR: [
            {
              ownerId: a,
              OR: [
                {
                  templateAssets: {
                    some: { matched: true, asset: { ownerId: b } },
                  },
                },
                {
                  templateServices: {
                    some: { matched: true, service: { ownerId: b } },
                  },
                },
                {
                  templateVenues: {
                    some: { matched: true, venue: { mayorId: b } },
                  },
                },
              ],
            },
            {
              ownerId: b,
              OR: [
                {
                  templateAssets: {
                    some: { matched: true, asset: { ownerId: a } },
                  },
                },
                {
                  templateServices: {
                    some: { matched: true, service: { ownerId: a } },
                  },
                },
                {
                  templateVenues: {
                    some: { matched: true, venue: { mayorId: a } },
                  },
                },
              ],
            },
          ],
        },
        select: { id: true },
      }),
      // Rule 3: Foxer <-> Foxer, co-working the same live event — the
      // organizer and one of its providers, or two different providers on
      // the same event.
      prisma.event.findFirst({
        where: {
          OR: [
            {
              organizerId: a,
              OR: [
                { venueTransactions: { some: { providerId: b } } },
                { assetTransactions: { some: { providerId: b } } },
                { serviceTransactions: { some: { providerId: b } } },
              ],
            },
            {
              organizerId: b,
              OR: [
                { venueTransactions: { some: { providerId: a } } },
                { assetTransactions: { some: { providerId: a } } },
                { serviceTransactions: { some: { providerId: a } } },
              ],
            },
            {
              AND: [
                {
                  OR: [
                    { venueTransactions: { some: { providerId: a } } },
                    { assetTransactions: { some: { providerId: a } } },
                    { serviceTransactions: { some: { providerId: a } } },
                  ],
                },
                {
                  OR: [
                    { venueTransactions: { some: { providerId: b } } },
                    { assetTransactions: { some: { providerId: b } } },
                    { serviceTransactions: { some: { providerId: b } } },
                  ],
                },
              ],
            },
          ],
        },
        select: { id: true },
      }),
    ]);

    return !!(rule1 || rule2 || rule3);
  }

  // Gates both *starting* a new thread and *sending* into an existing one —
  // a block in either direction shuts down messaging completely, same as
  // Messenger (unlike the old comment here claimed, this was never actually
  // checked; the Block model existed but nothing consulted it).
  static async canMessage(a: string, b: string) {
    if (a === b) return false;
    const blocked = await BlockRepo.isBlockedEitherWay(a, b);
    return !blocked;
  }

  static async startConversation(input: StartConversationInput) {
    const { requesterId, otherUserId } = input;
    if (requesterId === otherUserId) {
      throw new AppError("Cannot start a conversation with yourself", 400);
    }
    if (!(await ConversationService.canMessage(requesterId, otherUserId))) {
      throw new AppError("You can't message this citizen", 403);
    }

    const [userAId, userBId] = canonicalPair(requesterId, otherUserId);
    const existing = await ConversationRepository.findByPair(userAId, userBId);
    if (existing) return existing;

    // Two citizens start a chat only through an accepted voice request; a
    // chat with a Foxer is typed and opens at once.
    const people = await prisma.user.findMany({
      where: { id: { in: [requesterId, otherUserId] } },
      select: { roleType: true, systemRole: true },
    });
    if (!people.some(isFoxer)) {
      throw new AppError(
        "Send a voice request first.",
        403,
        "VOICE_REQUEST_REQUIRED",
      );
    }

    // A Foxer's first message to a Citizen they have no tie with waits in
    // the Citizen's Requests until they answer it.
    const request = await startsAsRequest(requesterId, otherUserId);
    if (request && (await declinedLately(requesterId, otherUserId))) {
      throw new AppError(
        "You can't send them a message request right now.",
        403,
        "MESSAGE_REQUEST_COOLDOWN",
      );
    }

    const conversation = await ConversationRepository.create({
      userAId,
      userBId,
      initiatorId: requesterId,
      status: request ? "pending" : "accepted",
      contextType: input.contextType,
      contextId: input.contextId,
      contextLabel: input.contextLabel,
    });

    return conversation;
  }

  // The recipient explicitly accepting a pending request.
  static async acceptRequest(conversationId: string, userId: string) {
    const conversation = await ConversationRepository.findById(conversationId);
    if (!conversation) throw notFound("Conversation");
    if (conversation.userAId !== userId && conversation.userBId !== userId) {
      throw new AppError("Unauthorized", 403);
    }

    const result = await ConversationRepository.accept(conversationId, userId);
    if (result.count === 0) {
      throw new AppError("No pending message request from this citizen", 404);
    }

    const accepter = await prisma.user.findUnique({
      where: { id: userId },
      select: { name: true },
    });
    notifyMessageRequestAccepted({
      requesterUserId: conversation.initiatorId,
      accepterId: userId,
      accepterName: accepter?.name ?? "Someone",
    });

    return { status: "accepted" as const };
  }

  // Declining deletes the request outright — same "just goes away" UX as a
  // declined follow request, rather than leaving a rejected thread around.
  static async declineRequest(conversationId: string, userId: string) {
    const request = await ConversationRepository.findById(conversationId);
    const declined = await VoiceService.declineRequest(conversationId, userId);
    if (!declined) {
      throw new AppError("No pending message request from this citizen", 404);
    }
    // A Foxer's request: they can't send this Citizen a new one for a while.
    if (request && (await startsAsRequest(request.initiatorId, userId))) {
      await recordDecline(request.initiatorId, userId);
    }
    return { status: "declined" as const };
  }

  // Shapes a raw conversation row (whatever fields the caller's query
  // happened to include) into the flat shape the frontend's `Conversation`
  // type expects — used by every path that hands a conversation back to the
  // client (the list, and both group-creation endpoints), so a freshly
  // created group comes back identically to how the list would render it
  // instead of leaking the raw participants-with-`.user` Prisma shape.
  private static formatConversation(
    c: {
      id: string;
      contextType: string | null;
      contextLabel: string | null;
      lastMessageAt: Date | null;
      createdAt: Date;
      status: string;
      initiatorId: string;
      isGroup: boolean;
      name: string | null;
      imgId?: string | null;
      userAId?: string | null;
      userBId?: string | null;
      userA?: ChatPerson | null;
      userB?: ChatPerson | null;
      participants?: {
        user: {
          id: string;
          name: string;
          imgId: string | null;
          roleType?: RoleType[];
        };
        role?: ConversationRole;
      }[];
      adminsOnly?: boolean;
      messages?: {
        content: string;
        senderId: string;
        sharedPostId?: string | null;
        attachmentUrls?: string[];
      }[];
      _count?: { messages: number };
      settings?: { muted: boolean; pinnedAt: Date | null }[];
      inboxVenueId?: string | null;
      inboxEventId?: string | null;
      guestId?: string | null;
      bookingId?: string | null;
      booking?: { eventId: string } | null;
      foxerEventId?: string | null;
      foxerEvent?: { id: string; name: string } | null;
      closedAt?: Date | null;
      inboxWith?: InboxCounterpart | null;
      inboxVenue?: { id: string; name: string } | null;
      inboxEvent?: { id: string; name: string } | null;
      guest?: { id: string; name: string; imgId: string | null } | null;
    },
    userId: string,
  ) {
    const lastMessage = c.messages?.[0];
    // A missing row (never muted/pinned) defaults to neither — see the
    // schema comment on ConversationSettings.
    const settings = c.settings?.[0];
    const base = {
      id: c.id,
      contextType: c.contextType,
      contextLabel: c.contextLabel,
      lastMessageAt: c.lastMessageAt,
      createdAt: c.createdAt,
      unreadCount: c._count?.messages ?? 0,
      status: c.status,
      // Only meaningful while status is "pending" — whether this user is
      // the one waiting on a reply/accept (they sent it) or the one being
      // asked (someone else sent it to them).
      isIncomingRequest: c.status === "pending" && c.initiatorId !== userId,
      lastMessage: lastMessage
        ? {
            content: lastMessage.content,
            isMine: lastMessage.senderId === userId,
            // A post or file sent without a caption has empty content; these
            // let the inbox say "Sent a post" instead of a blank line.
            hasSharedPost: !!lastMessage.sharedPostId,
            hasAttachments: (lastMessage.attachmentUrls?.length ?? 0) > 0,
            // Only there for a voice message, for the inbox to say so.
            ...(lastMessage.attachmentUrls?.some((u) => u.endsWith(".m4a")) && {
              isVoice: true,
            }),
          }
        : null,
      isMuted: settings?.muted ?? false,
      isPinned: !!settings?.pinnedAt,
      // Whether people send recordings here instead of typing.
      voiceOnly: !!c.bookingId,
      pinnedAt: settings?.pinnedAt ?? null,
    };

    // Shared Inbox: the guest sees the Venue or Event as the other side; its
    // team sees the guest, labelled with whose inbox this is. Each message
    // carries its own `sender`, which is how either side sees who wrote it.
    const inboxTarget = c.inboxVenue ?? c.inboxEvent;
    if (inboxTarget) {
      const inbox = {
        type: c.inboxVenue ? ("venue" as const) : ("event" as const),
        id: inboxTarget.id,
        name: inboxTarget.name,
        // Whether the person on the other side is a guest or a Supplier.
        with: c.inboxWith ?? ("guest" as const),
      };
      const viewerIsGuest = c.guestId === userId;
      return {
        ...base,
        isGroup: false as const,
        isInbox: true as const,
        inbox,
        viewerRole: viewerIsGuest ? ("guest" as const) : ("team" as const),
        // The guest's side of the thread is the Venue or Event, not a person;
        // the team's side is the guest.
        otherUser: viewerIsGuest ? null : (c.guest ?? null),
      };
    }

    if (c.isGroup) {
      const everyone = c.participants ?? [];
      const members = everyone
        .filter((p) => p.user.id !== userId)
        .map((p) => ({ ...p.user, role: p.role ?? "member" }));
      const me = everyone.find((p) => p.user.id === userId);
      const myRole = me?.role ?? "member";
      return {
        ...base,
        // A citizen in a group outside an event, made before groups were for
        // Foxers only, reads it but doesn't send (see assertFoxerMayPost).
        // Read from roleType, which the list has for each participant.
        ...(!c.bookingId &&
          !c.foxerEvent &&
          !!me &&
          !isFoxer({ roleType: me.user.roleType }) && { readOnly: true }),
        // An event's group chat (api#888): voice only for its citizens; its
        // Foxers (owner, admins) type, send photos and run it.
        voiceOnly: !!c.bookingId && !isChatAdmin(myRole),
        myRole,
        adminsOnly: c.adminsOnly ?? false,
        isGroup: true as const,
        // Set on an event's group chat.
        bookingId: c.bookingId ?? null,
        // Its Event, whose inbox a citizen texts the Foxers in.
        eventId: c.booking?.eventId ?? null,
        // A Foxers-only side chat: its Event, and whether it's over and
        // read-only.
        foxerEvent: c.foxerEvent ?? null,
        closed: !!c.closedAt,
        name: c.name ?? members.map((m) => m.name).join(", "),
        imgId: c.imgId ?? null,
        participants: members,
        // The creator — only they can remove other members (see
        // removeGroupMember); everyone can still rename/add freely.
        creatorId: c.initiatorId,
        otherUser: null,
      };
    }

    const citizens =
      !!c.userA && !!c.userB && !isFoxer(c.userA) && !isFoxer(c.userB);
    const otherUser = c.userAId === userId ? c.userB : c.userA;
    return {
      ...base,
      voiceOnly: citizens,
      isGroup: false as const,
      otherUser: publicPerson(otherUser),
    };
  }

  static async getConversationsForUser(userId: string) {
    const conversations = await ConversationRepository.findForUser(userId);
    const rows = conversations.map((c) =>
      ConversationService.formatConversation(c, userId),
    );
    // What each private chat between citizens costs, while charging is on.
    const paid = conversations.filter(
      (c, i) => !c.isGroup && rows[i].voiceOnly,
    );
    const states = paid.length ? await VoiceService.states(userId, paid) : null;
    // Which of them began as a voice request (api#810).
    const opened = paid.length
      ? await VoiceRequestRepo.openedAmong(paid.map((c) => c.id))
      : null;
    const formatted = rows.map((row) => {
      const voice = states?.get(row.id);
      return {
        ...row,
        ...(voice && { voice }),
        ...(opened?.has(row.id) && { openedByVoiceRequest: true }),
      };
    });
    // A Foxer's message request reaches its Citizen with its first message,
    // not when the Foxer opens the chat. (A citizen's voice request is left
    // as it was.)
    const shown = formatted.filter(
      (row) => !(row.isIncomingRequest && !row.lastMessage && !row.voiceOnly),
    );
    // Pinned threads float to the top (most-recently-pinned first);
    // everything else keeps the query's lastMessageAt/createdAt order —
    // Array.sort is stable, so a plain "pinned before unpinned" comparator
    // doesn't reshuffle the unpinned tail.
    return shown.sort((a, b) => {
      if (a.isPinned === b.isPinned) {
        if (!a.isPinned) return 0;
        return (
          new Date(b.pinnedAt!).getTime() - new Date(a.pinnedAt!).getTime()
        );
      }
      return a.isPinned ? -1 : 1;
    });
  }

  /**
   * Open (or reopen) a Shared Inbox thread (ADR 0005). A guest writes to a
   * Venue or an Event they have booked; an Event's team may also start one
   * with one of its attendees. Either way there is one thread per guest per
   * Venue or Event, so this finds before it creates.
   */
  static async startInboxConversation(
    callerId: string,
    input: { venueId?: string; eventId?: string; guestId?: string },
  ) {
    if (!!input.venueId === !!input.eventId) {
      throw new AppError("Give a venueId or an eventId", 400);
    }

    let target: { venueId: string } | { eventId: string };
    let label: string;
    let guestId = callerId;
    // A Venue's inbox only ever talks to guests.
    let inboxWith: InboxCounterpart = "guest";

    if (input.venueId) {
      if (input.guestId) {
        throw new AppError(
          "A venue's team answers messages; it doesn't start them",
          400,
        );
      }
      const venue = await prisma.venue.findUnique({
        where: { id: input.venueId },
        select: { id: true, name: true, status: true },
      });
      if (!venue || venue.status !== "available") {
        throw notFound("Venue");
      }
      if (
        await AppointmentAccess.canOnVenue(venue.id, callerId, "venue:reply")
      ) {
        throw new AppError("This is your venue's inbox — you answer it", 400);
      }
      target = { venueId: venue.id };
      label = venue.name;
    } else {
      const eventId = input.eventId!;
      const event = await prisma.event.findUnique({
        where: { id: eventId },
        select: { id: true, name: true },
      });
      if (!event) throw notFound("Event");

      const [answersGuests, answersSuppliers] = await Promise.all([
        AppointmentAccess.canOnEvent(
          eventId,
          callerId,
          "event:message-attendees",
        ),
        AppointmentAccess.canOnEvent(
          eventId,
          callerId,
          "event:message-suppliers",
        ),
      ]);
      if (input.guestId) {
        if (!answersGuests && !answersSuppliers) {
          throw new AppError("Unauthorized", 403);
        }
        guestId = input.guestId;
      } else if (answersGuests || answersSuppliers) {
        throw new AppError("This is your event's inbox — you answer it", 400);
      }

      // Only someone this Event actually deals with - a guest with a booking,
      // a guest who accepted a booker's invite (and so is in its group chat),
      // or one of its Suppliers - never an Event's inbox as a way to message
      // anyone at all. A thread keeps what it started as.
      const existing = await ConversationRepository.findInbox(
        { eventId },
        guestId,
      );
      const [attending, supplying] = existing
        ? [existing.inboxWith !== "supplier", existing.inboxWith === "supplier"]
        : await Promise.all([
            prisma.booking
              .findFirst({
                where: {
                  eventId,
                  OR: [
                    { userId: guestId },
                    {
                      attendees: {
                        some: {
                          userId: guestId,
                          inviteStatus: InviteStatus.accepted,
                        },
                      },
                    },
                  ],
                },
                select: { id: true },
              })
              .then(Boolean),
            ConversationRepository.findEventSuppliers(eventId).then((rows) =>
              rows.some((r) => r.user.id === guestId),
            ),
          ]);
      if (!attending && !supplying) {
        throw new AppError(
          input.guestId
            ? "That person isn't a guest of this event and doesn't supply it"
            : "Only this event's guests and its suppliers can message it",
          400,
        );
      }
      // Starting as a guest wins when someone is both.
      inboxWith = attending ? "guest" : "supplier";
      // The team member starting it needs the matching permission.
      if (
        input.guestId &&
        !(inboxWith === "guest" ? answersGuests : answersSuppliers)
      ) {
        throw new AppError("Unauthorized", 403);
      }
      target = { eventId };
      label = event.name;
    }

    const existing = await ConversationRepository.findInbox(target, guestId);
    const conversation =
      existing ??
      (await ConversationRepository.createInbox({
        target,
        guestId,
        inboxWith,
        initiatorId: callerId,
        contextLabel: label,
      }));

    const shaped = await ConversationRepository.findByIdWithListShape(
      conversation.id,
      callerId,
    );
    return ConversationService.formatConversation(shaped!, callerId);
  }

  /**
   * An Event's Suppliers, for its team to pick someone to message. Only for
   * those who may message them (the Owner and its Organizers); the caller is
   * left out, as an Owner may well supply their own Event.
   */
  static async listEventSuppliers(callerId: string, eventId: string) {
    if (
      !(await AppointmentAccess.canOnEvent(
        eventId,
        callerId,
        "event:message-suppliers",
      ))
    ) {
      throw new AppError("Unauthorized", 403);
    }
    const rows = await ConversationRepository.findEventSuppliers(eventId);
    return rows.filter((r) => r.user.id !== callerId);
  }

  static async setMuted(
    conversationId: string,
    userId: string,
    muted: boolean,
  ) {
    await ConversationService.assertParticipant(conversationId, userId);
    const conversation = await ConversationRepository.setMuted(
      conversationId,
      userId,
      muted,
    );
    if (!conversation) throw notFound("Conversation");
    return ConversationService.formatConversation(conversation, userId);
  }

  static async setPinned(
    conversationId: string,
    userId: string,
    pinned: boolean,
  ) {
    await ConversationService.assertParticipant(conversationId, userId);
    const conversation = await ConversationRepository.setPinned(
      conversationId,
      userId,
      pinned,
    );
    if (!conversation) throw notFound("Conversation");
    return ConversationService.formatConversation(conversation, userId);
  }

  // For a group, "participant" means row-in-ConversationParticipant; for a
  // 1:1 it's still just the two fixed columns — groups never touch
  // userAId/userBId at all (see the schema comment in messaging.prisma).
  private static async assertParticipant(
    conversationId: string,
    userId: string,
  ) {
    const conversation = await ConversationRepository.findById(conversationId);
    if (!conversation) throw notFound("Conversation");

    // A Shared Inbox thread has no fixed members: its guest, and whoever
    // answers that Venue's or Event's inbox right now. Worked out here once
    // and carried on the result, so every caller that goes on to emit or
    // notify reaches the current team through getMemberIds unchanged.
    const inbox = inboxOf(conversation);
    if (inbox) {
      const staff = await AppointmentAccess.staffIds(
        inbox.target,
        inbox.permission,
      );
      const memberIds = [
        conversation.guestId!,
        ...staff.filter((id) => id !== conversation.guestId),
      ];
      if (!memberIds.includes(userId)) throw new AppError("Unauthorized", 403);
      return { ...conversation, memberIds };
    }

    const isMember = conversation.isGroup
      ? conversation.participants.some((p) => p.userId === userId)
      : conversation.userAId === userId || conversation.userBId === userId;
    if (!isMember) throw new AppError("Unauthorized", 403);
    return { ...conversation, memberIds: undefined };
  }

  // Everyone who should receive a socket emit for this conversation —
  // all participants for a group, both sides for a 1:1, and for a Shared
  // Inbox thread the guest plus its current team (resolved by
  // assertParticipant, which is the only way such a thread reaches here).
  private static getMemberIds(conversation: {
    isGroup: boolean;
    userAId: string | null;
    userBId: string | null;
    participants: { userId: string }[];
    memberIds?: string[];
  }): string[] {
    if (conversation.memberIds) return conversation.memberIds;
    if (conversation.isGroup) {
      return conversation.participants.map((p) => p.userId);
    }
    return [conversation.userAId, conversation.userBId].filter(
      (id): id is string => !!id,
    );
  }

  /** A Foxers-only side chat of an Event, started by one of its Foxers. */
  static async createFoxerChat(input: {
    eventId: string;
    creatorId: string;
    name: string;
    memberIds: string[];
  }) {
    const { members } = await FoxerChatSvc.newChatMembers(
      input.eventId,
      input.creatorId,
      input.memberIds,
    );
    const made = await ConversationRepository.createFoxerChat({
      eventId: input.eventId,
      creatorId: input.creatorId,
      name: input.name,
      members,
    });
    const creator = await prisma.user.findUnique({
      where: { id: input.creatorId },
      select: { name: true },
    });
    const notice = await ConversationRepository.createSystemMessage(
      made.id,
      input.creatorId,
      `${creator?.name ?? "Someone"} started this chat`,
    );
    await ConversationRepository.touchLastMessage(made.id, new Date());
    for (const id of members.keys()) {
      emitToUser(io, id, SOCKET_EVENTS.NEW_MESSAGE, notice);
      emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
        queryKey: ["conversations"],
      });
    }
    const row = await ConversationRepository.findByIdWithListShape(
      made.id,
      input.creatorId,
    );
    return ConversationService.formatConversation(row!, input.creatorId);
  }

  /** The Event's side chats that this Foxer is in, open or closed. */
  static async listFoxerChats(eventId: string, userId: string) {
    await FoxerChatSvc.eventFor(eventId, userId);
    const all = await ConversationService.getConversationsForUser(userId);
    return all.filter(
      (c) => c.isGroup && "foxerEvent" in c && c.foxerEvent?.id === eventId,
    );
  }

  static async createGroupConversation(input: CreateGroupInput) {
    if (input.participantIds.length < 2) {
      throw new AppError("A group needs at least 2 other participants", 400);
    }
    await assertFoxerGroup(input.creatorId, input.participantIds);
    const conversation = await ConversationRepository.createGroup(input);
    return ConversationService.formatConversation(
      conversation,
      input.creatorId,
    );
  }

  static async leaveGroup(conversationId: string, userId: string) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );
    assertNotEventChat(conversation);
    if (!conversation.isGroup) {
      throw new AppError("Not a group conversation", 400);
    }
    const leaver = await prisma.user.findUnique({
      where: { id: userId },
      select: { name: true },
    });
    // memberIds computed *before* removal — so the system message still
    // reaches the person who's leaving too (their own window is about to
    // close client-side either way, but everyone else's history is what
    // matters here).
    const memberIds = ConversationService.getMemberIds(conversation);

    await ConversationRepository.removeParticipant(conversationId, userId);

    const notice = await ConversationRepository.createSystemMessage(
      conversationId,
      userId,
      `${leaver?.name ?? "Someone"} left the group`,
    );
    await ConversationRepository.touchLastMessage(conversationId, new Date());

    for (const id of memberIds) {
      emitToUser(io, id, SOCKET_EVENTS.NEW_MESSAGE, notice);
      emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
        queryKey: ["conversations"],
      });
    }
    return { success: true as const };
  }

  // Only the group's creator can remove someone else — anyone can add or
  // rename (Messenger's default), but kicking is deliberately narrower so
  // membership can't be stripped by just anyone in the thread.
  static async removeGroupMember(
    conversationId: string,
    requesterId: string,
    targetUserId: string,
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      requesterId,
    );
    // An event chat follows its guest list; its Foxers can still take a
    // citizen out of it (api#888).
    if (conversation.bookingId) {
      return EventChatSvc.removeCitizen(
        conversation.bookingId,
        requesterId,
        targetUserId,
      );
    }
    if (!conversation.isGroup) {
      throw new AppError("Not a group conversation", 400);
    }
    if (conversation.foxerEventId) {
      FoxerChatSvc.assertMayManage(conversation, requesterId);
      const target = conversation.participants.find(
        (p) => p.userId === targetUserId,
      );
      if (target?.role === "owner") {
        throw new AppError("Whoever started this chat stays in it", 403);
      }
    } else if (conversation.initiatorId !== requesterId) {
      throw new AppError("Only the group creator can remove members", 403);
    }
    if (targetUserId === requesterId) {
      throw new AppError("Use leave instead of removing yourself", 400);
    }
    const isTargetMember = conversation.participants.some(
      (p) => p.userId === targetUserId,
    );
    if (!isTargetMember) {
      throw new AppError("That person is not in this group", 400);
    }

    const [requester, target] = await Promise.all([
      prisma.user.findUnique({
        where: { id: requesterId },
        select: { name: true },
      }),
      prisma.user.findUnique({
        where: { id: targetUserId },
        select: { name: true },
      }),
    ]);

    // memberIds computed before removal so the notice still reaches the
    // person being removed — they get a dedicated GROUP_REMOVED event too
    // (see below) to close their window client-side.
    const memberIds = ConversationService.getMemberIds(conversation);

    await ConversationRepository.removeParticipant(
      conversationId,
      targetUserId,
    );

    const notice = await ConversationRepository.createSystemMessage(
      conversationId,
      requesterId,
      `${requester?.name ?? "Someone"} removed ${target?.name ?? "a member"}`,
    );
    await ConversationRepository.touchLastMessage(conversationId, new Date());

    for (const id of memberIds) {
      emitToUser(io, id, SOCKET_EVENTS.NEW_MESSAGE, notice);
      emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
        queryKey: ["conversations"],
      });
    }
    emitToUser(io, targetUserId, SOCKET_EVENTS.GROUP_REMOVED, {
      conversationId,
    });

    return { success: true as const };
  }

  static async renameGroup(
    conversationId: string,
    userId: string,
    name: string | null,
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );
    assertNotEventChat(conversation);
    if (!conversation.isGroup) {
      throw new AppError("Not a group conversation", 400);
    }
    if (conversation.foxerEventId) {
      assertOpen(conversation);
      FoxerChatSvc.assertMayManage(conversation, userId);
    }
    const updated = await ConversationRepository.renameGroup(
      conversationId,
      name,
    );
    const memberIds = ConversationService.getMemberIds(conversation);
    for (const id of memberIds) {
      emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
        queryKey: ["conversations"],
      });
    }
    return ConversationService.formatConversation(updated, userId);
  }

  static async addParticipantsToGroup(
    conversationId: string,
    requesterId: string,
    newUserIds: string[],
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      requesterId,
    );
    assertNotEventChat(conversation);
    if (!conversation.isGroup) {
      throw new AppError("Not a group conversation", 400);
    }
    if (conversation.foxerEventId) {
      await FoxerChatSvc.assertMayAdd(conversation, requesterId, newUserIds);
    } else {
      await assertFoxerGroup(requesterId, newUserIds);
    }
    const [requester, newUsers] = await Promise.all([
      prisma.user.findUnique({
        where: { id: requesterId },
        select: { name: true },
      }),
      prisma.user.findMany({
        where: { id: { in: newUserIds } },
        select: { name: true },
      }),
    ]);

    const updated = await ConversationRepository.addParticipants(
      conversationId,
      newUserIds,
    );
    const memberIds = updated
      ? ConversationService.getMemberIds({ ...updated, isGroup: true })
      : [];

    const names = newUsers.map((u) => u.name).join(", ");
    const notice = await ConversationRepository.createSystemMessage(
      conversationId,
      requesterId,
      names
        ? `${requester?.name ?? "Someone"} added ${names}`
        : `${requester?.name ?? "Someone"} updated the group`,
    );
    await ConversationRepository.touchLastMessage(conversationId, new Date());

    for (const id of memberIds) {
      emitToUser(io, id, SOCKET_EVENTS.NEW_MESSAGE, notice);
      emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
        queryKey: ["conversations"],
      });
    }
    return updated
      ? ConversationService.formatConversation(updated, requesterId)
      : null;
  }

  static async getMessages(
    conversationId: string,
    userId: string,
    opts: { limit?: number; before?: Date } = {},
  ) {
    await ConversationService.assertParticipant(conversationId, userId);
    return ConversationRepository.findMessages(conversationId, {
      limit: Math.min(opts.limit ?? 30, 100),
      before: opts.before,
    });
  }

  /**
   * A recorded clip, the only thing a voice-only chat takes from its members:
   * an event's group chat (api#645) or two citizens' private chat (api#657).
   */
  static async sendVoice(
    conversationId: string,
    senderId: string,
    recording: Buffer,
    // The client's Idempotency-Key, so a retry isn't saved or charged twice.
    clientKey?: string,
    // The bars the recorder drew, 0 to 1; the length is measured here.
    waveform: number[] = [],
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      senderId,
    );
    const reason = await voiceOnlyReason(conversation);
    if (!reason) {
      throw new AppError("This chat doesn't take voice messages", 400);
    }
    assertMaySend(conversation, senderId);
    // Refused before the clip is converted and stored.
    if (!conversation.isGroup) {
      const otherId =
        conversation.userAId === senderId
          ? conversation.userBId
          : conversation.userAId;
      if (
        otherId &&
        !(await ConversationService.canMessage(senderId, otherId))
      ) {
        throw new AppError("You can't message this citizen", 403);
      }
    }
    // Group chats are free; only two citizens' private chat is paid.
    const charged =
      reason === CITIZEN_VOICE_ONLY && (await VoiceService.chargingOn());
    const alreadySent = async () => {
      if (!charged || !clientKey) return null;
      const id = await VoiceService.sentWith(
        senderId,
        conversationId,
        clientKey,
      );
      return id ? ConversationRepository.findSentMessage(id) : null;
    };
    const earlier = await alreadySent();
    if (earlier) return earlier;
    if (charged) {
      await VoiceService.assertCanSend(senderId, {
        ...conversation,
        id: conversationId,
      });
    }

    const { audio, durationSec } = await convertVoice(recording);
    const url = await S3Svc.uploadVoice(senderId, audio);
    const heard = {
      voiceDurationMs: Math.round(durationSec * 1000),
      voiceWaveform: waveform,
    };
    // Once the message is saved the recording is in use, whatever fails next.
    let stored = false;
    try {
      return await ConversationService.sendMessage(
        { conversationId, senderId, content: "", attachmentUrls: [url] },
        {
          voice: true,
          save: async (data) => {
            const withVoice = { ...data, ...heard };
            const message = charged
              ? await VoiceService.sendCharged(
                  conversationId,
                  senderId,
                  clientKey,
                  (tx) => ConversationRepository.createMessage(withVoice, tx),
                )
              : await ConversationRepository.createMessage(withVoice);
            stored = true;
            return message;
          },
        },
      );
    } catch (e) {
      if (stored) throw e;
      await S3Svc.deleteVoice(senderId, url);
      // The same request arriving twice at once: the other one saved it.
      const saved = await alreadySent();
      if (saved) return saved;
      throw e;
    }
  }

  /** Stop paying for a chat, resume, or take over (api#658). */
  static async setVoicePayer(
    conversationId: string,
    userId: string,
    action: "stop" | "resume" | "take",
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );
    if (
      (await voiceOnlyReason(conversation)) !== CITIZEN_VOICE_ONLY ||
      !(await VoiceService.chargingOn())
    ) {
      throw new AppError("This chat isn't paid for.", 400);
    }
    await VoiceService.setPayer(userId, conversation, action);
    for (const id of ConversationService.getMemberIds(conversation)) {
      emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
        queryKey: ["conversations"],
      });
    }
    const updated = await ConversationRepository.findById(conversationId);
    return VoiceService.stateOf(userId, updated!);
  }

  static async sendMessage(
    {
      conversationId,
      senderId,
      content,
      sharedPostId,
      attachmentUrls,
      replyToId,
      isForwarded,
    }: SendMessageInput,
    {
      voice = false,
      save = ConversationRepository.createMessage,
    }: {
      voice?: boolean;
      /** How the message is stored: a paid one is charged as it is saved. */
      save?: typeof ConversationRepository.createMessage;
    } = {},
  ) {
    const trimmed = content.trim();
    // A shared post or an attachment can stand on its own (no caption) —
    // only a plain text message needs non-empty content.
    if (!trimmed && !sharedPostId && !attachmentUrls?.length) {
      throw new AppError("Message cannot be empty", 400);
    }

    const conversation = await ConversationService.assertParticipant(
      conversationId,
      senderId,
    );
    assertMaySend(conversation, senderId);
    await assertFoxerMayPost(conversation, senderId);
    const reason = voice ? null : await typingRefusal(conversation, senderId);
    // A Republic post sent on its own is not typing, so citizens can still
    // share one with each other.
    const postAlone =
      reason === CITIZEN_VOICE_ONLY &&
      !!sharedPostId &&
      !trimmed &&
      !attachmentUrls?.length;
    if (reason && !postAlone) throw voiceOnly(reason);

    // A block that happens *after* a 1:1 thread already exists must still
    // shut down new sends into it — canMessage above only stops a fresh
    // thread from being started. Groups are exempt: Messenger doesn't pull
    // someone out of a group over an unrelated 1:1 block either.
    if (!conversation.isGroup) {
      const otherId =
        conversation.userAId === senderId
          ? conversation.userBId
          : conversation.userAId;
      if (
        otherId &&
        !(await ConversationService.canMessage(senderId, otherId))
      ) {
        throw new AppError("You can't message this citizen", 403);
      }
    }

    if (sharedPostId) {
      const post = await prisma.post.findUnique({
        where: { id: sharedPostId },
        select: { id: true },
      });
      if (!post) throw notFound("Post");
    }

    if (replyToId) {
      const replyTarget =
        await ConversationRepository.findMessageById(replyToId);
      if (!replyTarget || replyTarget.conversationId !== conversationId) {
        throw notFound("Message");
      }
    }

    // While a Foxer's request waits, they get one message in. (A pending chat
    // between two citizens is a paid voice request, with rules of its own.)
    const asking =
      conversation.status === "pending" &&
      conversation.initiatorId === senderId &&
      (await senderIsFoxer(senderId));
    const data = {
      conversationId,
      senderId,
      content: trimmed,
      sharedPostId,
      attachmentUrls,
      replyToId,
      isForwarded,
    };
    // The limit is checked and the message saved with the chat's row held, so
    // two sends at once can't both find nothing sent yet and both get in.
    const message = asking
      ? await prisma.$transaction(async (tx) => {
          const status = await ConversationRepository.lockForSend(
            conversationId,
            tx,
          );
          if (status === "pending") {
            const sent = await ConversationRepository.countSentBy(
              conversationId,
              senderId,
              tx,
            );
            if (sent >= MESSAGES_WHILE_PENDING) {
              throw new AppError(
                "Wait for them to accept your message request.",
                403,
                "REQUEST_PENDING",
              );
            }
          }
          return save(data, tx);
        })
      : await save(data);
    // The recipient replying to a pending request is an implicit accept —
    // same as Instagram/Messenger requests — so it doesn't also require a
    // separate explicit "Accept" tap for the conversation to unlock normally.
    if (
      conversation.status === "pending" &&
      conversation.initiatorId !== senderId
    ) {
      const result = await ConversationRepository.accept(
        conversationId,
        senderId,
      );
      if (result.count > 0) {
        const accepter = await prisma.user.findUnique({
          where: { id: senderId },
          select: { name: true },
        });
        notifyMessageRequestAccepted({
          requesterUserId: conversation.initiatorId,
          accepterId: senderId,
          accepterName: accepter?.name ?? "Someone",
        });
      }
    }

    // The request reaches the Citizen with its first message.
    if (asking) {
      const otherId =
        conversation.userAId === senderId
          ? conversation.userBId
          : conversation.userAId;
      const sender = await prisma.user.findUnique({
        where: { id: senderId },
        select: { name: true },
      });
      if (otherId) {
        notifyMessageRequest({
          targetUserId: otherId,
          requesterId: senderId,
          requesterName: sender?.name ?? "Someone",
        });
      }
    }

    const now = new Date();
    await ConversationRepository.touchLastMessage(conversationId, now);

    if (sharedPostId) {
      prisma.post
        .update({
          where: { id: sharedPostId },
          data: { sendsCount: { increment: 1 } },
        })
        .catch(() => {});
    }

    for (const id of ConversationService.getMemberIds(conversation)) {
      emitToUser(io, id, SOCKET_EVENTS.NEW_MESSAGE, message);
    }

    if (conversation.isGroup && trimmed) {
      const sender = await prisma.user.findUnique({
        where: { id: senderId },
        select: { name: true },
      });
      notifyGroupMentions(
        trimmed,
        senderId,
        sender?.name ?? "Someone",
        conversation,
        ConversationService.getMemberIds(conversation),
      ).catch((err) =>
        console.warn(
          "[ConversationService] Best-effort mention notification failed:",
          err,
        ),
      );
    }

    return message;
  }

  static async markRead(conversationId: string, userId: string) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );
    const { lastReadAt } = await ConversationRepository.markRead(
      conversationId,
      userId,
    );

    const otherMemberIds = ConversationService.getMemberIds(
      conversation,
    ).filter((id) => id !== userId);
    for (const id of otherMemberIds) {
      emitToUser(io, id, SOCKET_EVENTS.READ_RECEIPT, {
        conversationId,
        userId,
        lastReadAt,
      });
    }
    return { lastReadAt };
  }

  // Read receipts scoped to a conversation — one row per participant who
  // has ever read it. The frontend compares each row's `lastReadAt`
  // against a message's `createdAt` to know who's seen it.
  static async getReadReceipts(conversationId: string, userId: string) {
    await ConversationService.assertParticipant(conversationId, userId);
    return ConversationRepository.getReadReceipts(conversationId);
  }

  static async searchMessages(
    conversationId: string,
    userId: string,
    query: string,
  ) {
    await ConversationService.assertParticipant(conversationId, userId);
    const trimmed = query.trim();
    if (!trimmed) return [];
    return ConversationRepository.searchMessages(conversationId, trimmed);
  }

  static async editMessage(
    conversationId: string,
    messageId: string,
    userId: string,
    content: string,
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );

    // Rewording an old message is typing too.
    await assertFoxerMayPost(conversation, userId);
    const reason = await typingRefusal(conversation, userId);
    if (reason) throw voiceOnly(reason);

    const existing = await ConversationRepository.findMessageById(messageId);
    if (!existing || existing.conversationId !== conversationId) {
      throw notFound("Message");
    }
    if (existing.senderId !== userId) {
      throw new AppError("Unauthorized", 403);
    }
    if (existing.type === "system") {
      throw new AppError("Cannot edit a system message", 400);
    }

    const trimmed = content.trim();
    if (!trimmed) throw new AppError("Message cannot be empty", 400);

    const updated = await ConversationRepository.editMessage(
      messageId,
      userId,
      trimmed,
    );
    if (!updated) throw notFound("Message");

    for (const id of ConversationService.getMemberIds(conversation)) {
      emitToUser(io, id, SOCKET_EVENTS.MESSAGE_EDITED, updated);
    }
    return updated;
  }

  // Anyone in the thread can pin/unpin — same "shared, not per-user" model
  // as a Messenger pinned message, unlike conversation mute/pin which are
  // each viewer's own setting.
  /** "Only admins can send" in an event's group chat (api#888). */
  static async setAdminsOnly(
    conversationId: string,
    userId: string,
    on: boolean,
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );
    if (!conversation.bookingId) {
      throw new AppError("Only an event's group chat has this.", 400);
    }
    if (!isEventChatAdmin(conversation, userId)) {
      throw new AppError("Only the event's Foxers can change this.", 403);
    }
    if (conversation.adminsOnly === on) return { adminsOnly: on };

    await ConversationRepository.setAdminsOnly(conversationId, on);
    const notice = await ConversationRepository.createSystemMessage(
      conversationId,
      userId,
      on
        ? "Only the event's Foxers can send messages"
        : "Everyone can send messages again",
    );
    await ConversationRepository.touchLastMessage(conversationId, new Date());
    for (const id of ConversationService.getMemberIds(conversation)) {
      emitToUser(io, id, SOCKET_EVENTS.NEW_MESSAGE, notice);
      emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
        queryKey: ["conversations"],
      });
    }
    return { adminsOnly: on };
  }

  static async setPinnedMessage(
    conversationId: string,
    messageId: string,
    userId: string,
    pinned: boolean,
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );

    const message = await ConversationRepository.findMessageById(messageId);
    if (!message || message.conversationId !== conversationId) {
      throw notFound("Message");
    }
    if (message.type === "system") {
      throw new AppError("Cannot pin a system message", 400);
    }
    // In an event's group chat only its Foxers pin (api#888).
    if (conversation.bookingId && !isEventChatAdmin(conversation, userId)) {
      throw new AppError("Only the event's Foxers can pin here.", 403);
    }

    const updated = await ConversationRepository.setPinnedMessage(
      conversationId,
      messageId,
      pinned,
    );

    for (const id of ConversationService.getMemberIds(conversation)) {
      emitToUser(io, id, SOCKET_EVENTS.MESSAGE_PINNED, {
        conversationId,
        messageId: pinned ? messageId : null,
      });
    }
    return updated;
  }

  static async getPinnedMessage(conversationId: string, userId: string) {
    await ConversationService.assertParticipant(conversationId, userId);
    return ConversationRepository.findPinnedMessage(conversationId);
  }

  static async setGroupPhoto(
    conversationId: string,
    userId: string,
    imgId: string | null,
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );
    assertNotEventChat(conversation);
    if (!conversation.isGroup) {
      throw new AppError("Not a group conversation", 400);
    }
    if (conversation.foxerEventId) {
      assertOpen(conversation);
      FoxerChatSvc.assertMayManage(conversation, userId);
    }
    const updated = await ConversationRepository.setGroupPhoto(
      conversationId,
      imgId,
    );
    for (const id of ConversationService.getMemberIds(conversation)) {
      emitToUser(io, id, SOCKET_EVENTS.DATA_INVALIDATE, {
        queryKey: ["conversations"],
      });
    }
    return ConversationService.formatConversation(updated, userId);
  }

  // Used by the socket gateway to scope presence broadcasts (see
  // socket.gateway.ts) — everyone this user has a 1:1 thread with.
  static async getPartnerIds(userId: string) {
    return ConversationRepository.getPartnerIds(userId);
  }

  // Used by the socket gateway to relay a "typing" signal to the other
  // participant(s) — throws (caught by the gateway) if userId isn't
  // actually a participant, same guard assertParticipant enforces
  // elsewhere. Returns everyone else in the thread (plural for groups).
  static async getRecipientIds(conversationId: string, userId: string) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );
    return ConversationService.getMemberIds(conversation).filter(
      (id) => id !== userId,
    );
  }

  // Per-user "Delete Chat" — drops the thread from this user's list only.
  // See the schema comment on hiddenForA/hiddenForB for why it isn't a hard
  // delete: the other side's view and the message history are untouched.
  static async deleteChatForUser(conversationId: string, userId: string) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );
    // Hiding is per side of a pair; a Shared Inbox thread has no pair, and
    // the team's copy is shared by everyone on it.
    if (conversation.memberIds) {
      throw new AppError("A venue or event conversation can't be deleted", 400);
    }
    const side = conversation.userAId === userId ? "A" : "B";
    await ConversationRepository.hideForUser(conversationId, side);
    return { success: true as const };
  }

  // Hard delete, both sides — same "unsend" semantics as Messenger, not a
  // per-user hide. Only the sender may delete their own message.
  static async deleteMessage(
    conversationId: string,
    messageId: string,
    userId: string,
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );

    const message = await ConversationRepository.findMessageById(messageId);
    if (!message || message.conversationId !== conversationId) {
      throw notFound("Message");
    }
    // An event chat's Foxers may take down anyone's message (api#888).
    if (
      message.senderId !== userId &&
      !isEventChatAdmin(conversation, userId)
    ) {
      throw new AppError("Unauthorized", 403);
    }

    const result = await ConversationRepository.deleteMessage(
      messageId,
      message.senderId,
    );
    if (result.count === 0) throw notFound("Message");

    const payload = { conversationId, messageId };
    for (const id of ConversationService.getMemberIds(conversation)) {
      emitToUser(io, id, SOCKET_EVENTS.MESSAGE_DELETED, payload);
    }

    return { success: true as const };
  }

  static async reactToMessage(
    conversationId: string,
    messageId: string,
    userId: string,
    emoji: string | null,
  ) {
    const conversation = await ConversationService.assertParticipant(
      conversationId,
      userId,
    );

    const message = await ConversationRepository.findMessageById(messageId);
    if (!message || message.conversationId !== conversationId) {
      throw notFound("Message");
    }

    const reactions = await ConversationRepository.setMessageReaction(
      messageId,
      userId,
      emoji,
    );

    const payload = { conversationId, messageId, reactions };
    for (const id of ConversationService.getMemberIds(conversation)) {
      emitToUser(io, id, SOCKET_EVENTS.MESSAGE_REACTION, payload);
    }

    return { reactions };
  }
}

async function senderIsFoxer(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { roleType: true, systemRole: true },
  });
  return !!user && isFoxer(user);
}
