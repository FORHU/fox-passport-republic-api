import type { Prisma, VoiceRequestStatus } from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

type Db = AppTransactionClient;

const PERSON = {
  id: true,
  name: true,
  imgId: true,
  roleType: true,
  systemRole: true,
  identityVerifiedAt: true,
  voiceRequestsFrom: true,
  profile: { select: { imgId: true } },
} as const;

export type VoicePerson = Prisma.UserGetPayload<{ select: typeof PERSON }>;

/** Private voice requests and what the Voice card reads (api#810). */
export default class VoiceRequestRepo {
  static transaction<T>(work: (tx: Db) => Promise<T>) {
    return prisma.$transaction(work);
  }

  static person(userId: string) {
    return prisma.user.findUnique({ where: { id: userId }, select: PERSON });
  }

  static setAudience(
    userId: string,
    voiceRequestsFrom: "everyone" | "following" | "nobody",
  ) {
    return prisma.user.update({
      where: { id: userId },
      data: { voiceRequestsFrom },
      select: { voiceRequestsFrom: true },
    });
  }

  static async follows(followerId: string, followingId: string) {
    const row = await prisma.follow.findFirst({
      where: { followerId, followingId, status: "accepted" },
      select: { followerId: true },
    });
    return !!row;
  }

  /** People both of them follow. */
  static friendsInCommon(a: string, b: string, take = 3) {
    return prisma.user.findMany({
      where: {
        AND: [
          { followers: { some: { followerId: a, status: "accepted" } } },
          { followers: { some: { followerId: b, status: "accepted" } } },
        ],
      },
      select: { name: true },
      take,
    });
  }

  /** The next event both are going to, as host or accepted guest. */
  static sharedEvent(a: string, b: string) {
    const going = (userId: string): Prisma.EventWhereInput => ({
      OR: [
        { clientId: userId },
        {
          bookings: {
            some: {
              attendees: { some: { userId, inviteStatus: "accepted" } },
            },
          },
        },
      ],
    });
    return prisma.event.findFirst({
      where: { startAt: { gte: new Date() }, AND: [going(a), going(b)] },
      orderBy: { startAt: "asc" },
      select: { name: true, startAt: true },
    });
  }

  static hasPending(fromId: string, toId: string) {
    return prisma.voiceRequest.count({
      where: { fromId, toId, status: "pending" },
    });
  }

  static sentSince(db: Db, fromId: string, since: Date) {
    return db.voiceRequest.count({
      where: { fromId, createdAt: { gte: since } },
    });
  }

  static create(db: Db, data: Prisma.VoiceRequestUncheckedCreateInput) {
    return db.voiceRequest.create({ data });
  }

  static find(id: string) {
    return prisma.voiceRequest.findUnique({ where: { id } });
  }

  static list(where: Prisma.VoiceRequestWhereInput) {
    return prisma.voiceRequest.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: 100,
    });
  }

  /** Pending requests that are past their 48 hours. */
  static overdue(now: Date, take = 200) {
    return prisma.voiceRequest.findMany({
      where: { status: "pending", expiresAt: { lte: now } },
      take,
    });
  }

  static pendingBetween(a: string, b: string) {
    return prisma.voiceRequest.findMany({
      where: {
        status: "pending",
        OR: [
          { fromId: a, toId: b },
          { fromId: b, toId: a },
        ],
      },
    });
  }

  /** Moves a pending request on once; false when it had already moved. */
  static async close(
    db: Db,
    id: string,
    status: VoiceRequestStatus,
    conversationId?: string,
  ) {
    const done = await db.voiceRequest.updateMany({
      where: { id, status: "pending" },
      data: { status, answeredAt: new Date(), conversationId },
    });
    return done.count === 1;
  }

  /** The private chat between two people, made or opened. */
  static openChat(
    db: Db,
    userAId: string,
    userBId: string,
    initiatorId: string,
  ) {
    return db.conversation.upsert({
      where: { userAId_userBId: { userAId, userBId } },
      create: { userAId, userBId, initiatorId, status: "accepted" },
      update: { status: "accepted", hiddenForA: false, hiddenForB: false },
      select: { id: true },
    });
  }

  static touchChat(db: Db, id: string) {
    return db.conversation.update({
      where: { id },
      data: { lastMessageAt: new Date() },
    });
  }

  static hasChat(userAId: string, userBId: string) {
    return prisma.conversation.count({ where: { userAId, userBId } });
  }

  /** Which of these chats a voice request opened. */
  static async openedAmong(conversationIds: string[]) {
    const rows = await prisma.voiceRequest.findMany({
      where: { conversationId: { in: conversationIds } },
      select: { conversationId: true },
    });
    return new Set(rows.map((r) => r.conversationId));
  }

  static stampCount(userId: string) {
    return prisma.passportStamp.count({ where: { passport: { userId } } });
  }

  static async eventNameOfPost(postId: string) {
    const post = await prisma.post.findUnique({
      where: { id: postId },
      select: { event: { select: { name: true } } },
    });
    return post?.event?.name ?? null;
  }
}
