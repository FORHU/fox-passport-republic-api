import type { Prisma } from "@prisma/client";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

type Db = AppTransactionClient;

/** Balances, their history and who pays for a chat (api#658). */
export default class VoiceRepo {
  static transaction<T>(work: (tx: Db) => Promise<T>) {
    return prisma.$transaction(work);
  }

  static async balances(userIds: string[]) {
    const rows = await prisma.voiceBalance.findMany({
      where: { userId: { in: userIds } },
      select: { userId: true, remaining: true },
    });
    return new Map(rows.map((r) => [r.userId, r.remaining]));
  }

  /** "chat:payer" for every chat someone has been charged in. */
  static async charged(conversationIds: string[]) {
    const rows = await prisma.voiceEntry.groupBy({
      by: ["conversationId", "userId"],
      where: { conversationId: { in: conversationIds }, type: "spend" },
    });
    return new Set(rows.map((r) => `${r.conversationId}:${r.userId}`));
  }

  static history(userId: string, take = 50) {
    return prisma.voiceEntry.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      take,
      select: {
        id: true,
        delta: true,
        type: true,
        conversationId: true,
        createdAt: true,
      },
    });
  }

  static findByKey(key: string) {
    return prisma.voiceEntry.findUnique({
      where: { key },
      select: { messageId: true, conversationId: true },
    });
  }

  static payer(tx: Db, conversationId: string) {
    return tx.conversation.findUnique({
      where: { id: conversationId },
      select: {
        initiatorId: true,
        voicePayerId: true,
        voicePayingStoppedAt: true,
      },
    });
  }

  /** Takes one message, or says there was none: the row is locked meanwhile. */
  static async take(tx: Db, userId: string) {
    const done = await tx.voiceBalance.updateMany({
      where: { userId, remaining: { gt: 0 } },
      data: { remaining: { decrement: 1 } },
    });
    return done.count === 1;
  }

  /** Takes this many messages, or as many as are left. */
  static async takeUpTo(tx: Db, userId: string, messages: number) {
    await tx.$executeRaw`SELECT "userId" FROM voice_balances WHERE "userId" = ${userId} FOR UPDATE`;
    const balance = await tx.voiceBalance.findUnique({ where: { userId } });
    const taken = Math.min(balance?.remaining ?? 0, messages);
    if (taken > 0) {
      await tx.voiceBalance.update({
        where: { userId },
        data: { remaining: { decrement: taken } },
      });
    }
    return taken;
  }

  static record(tx: Db, entry: Prisma.VoiceEntryUncheckedCreateInput) {
    return tx.voiceEntry.create({ data: entry });
  }

  /** What each person has spent in a chat and not had back. */
  static async netSpent(tx: Db, conversationId: string) {
    const rows = await tx.voiceEntry.groupBy({
      by: ["userId"],
      where: { conversationId, type: { in: ["spend", "returned"] } },
      _sum: { delta: true },
    });
    return rows
      .map((r) => ({ userId: r.userId, spent: -(r._sum.delta ?? 0) }))
      .filter((r) => r.spent > 0);
  }

  static returnsSoFar(tx: Db, conversationId: string, userId: string) {
    return tx.voiceEntry.count({
      where: { conversationId, userId, type: "returned" },
    });
  }

  static give(tx: Db, userId: string, messages: number) {
    return tx.voiceBalance.upsert({
      where: { userId },
      create: { userId, remaining: messages },
      update: { remaining: { increment: messages } },
    });
  }

  /** A message request still waiting for its recipient. */
  static pendingRequest(tx: Db, where: Prisma.ConversationWhereInput) {
    return tx.conversation.findFirst({
      where: { ...where, status: "pending" },
      select: { id: true },
    });
  }

  /** Deletes a request waiting for this person; false when there is none. */
  static async deleteRequest(tx: Db, id: string, userId: string) {
    const done = await tx.conversation.deleteMany({
      where: {
        id,
        status: "pending",
        initiatorId: { not: userId },
        OR: [{ userAId: userId }, { userBId: userId }],
      },
    });
    return done.count === 1;
  }

  static async hasSpent(tx: Db, conversationId: string, userId: string) {
    const entry = await tx.voiceEntry.findFirst({
      where: { conversationId, userId, type: "spend" },
      select: { id: true },
    });
    return !!entry;
  }

  static setPaying(
    conversationId: string,
    data: { voicePayerId?: string; voicePayingStoppedAt: Date | null },
    expectedPayerId?: string | null,
  ) {
    return prisma.conversation.updateMany({
      where: {
        id: conversationId,
        ...(expectedPayerId !== undefined && {
          voicePayerId: expectedPayerId,
        }),
      },
      data,
    });
  }
}
