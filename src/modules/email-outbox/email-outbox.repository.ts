import { Prisma } from "@prisma/client";
import { prisma, AppTransactionClient } from "../../utils/prisma";

export type OutboxRow = {
  id: string;
  kind: string;
  to: string;
  payload: Prisma.JsonValue | null;
  attempts: number;
};

export type NewOutboxRow = {
  kind: string;
  to: string;
  payload: Prisma.InputJsonValue;
  dedupeKey: string;
  /** Not before this time; default is now. */
  nextAttemptAt?: Date;
};

export default class EmailOutboxRepo {
  /**
   * Writes emails to send; one already written under the same `dedupeKey` is
   * left alone. Pass the transaction of the change that causes them, so both
   * happen or neither does. Returns how many were new.
   */
  static async enqueue(rows: NewOutboxRow[], tx?: AppTransactionClient) {
    if (rows.length === 0) return 0;
    const { count } = await (tx ?? prisma).emailOutbox.createMany({
      data: rows,
      skipDuplicates: true,
    });
    return count;
  }

  /**
   * Takes up to `limit` emails that are due, leasing them until `leaseUntil`.
   * SKIP LOCKED with the lease means two senders (two API instances, or a
   * run that overlaps the last) never take the same row; a sender that dies
   * leaves its rows to be taken again once the lease runs out.
   */
  static async takeDue(
    now: Date,
    leaseUntil: Date,
    limit: number,
  ): Promise<OutboxRow[]> {
    return prisma.$queryRaw<OutboxRow[]>`
      UPDATE email_outbox SET "lockedUntil" = ${leaseUntil}, "updatedAt" = ${now}
      WHERE id IN (
        SELECT id FROM email_outbox
        WHERE status = 'pending'
          AND "nextAttemptAt" <= ${now}
          AND ("lockedUntil" IS NULL OR "lockedUntil" < ${now})
        ORDER BY "nextAttemptAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, kind, "to", payload, attempts`;
  }

  /** Sent: what it carried is no longer kept. */
  static async markSent(id: string, providerId: string | null, now: Date) {
    await prisma.emailOutbox.update({
      where: { id },
      data: {
        status: "sent",
        sentAt: now,
        providerId,
        payload: Prisma.DbNull,
        lockedUntil: null,
        attempts: { increment: 1 },
        lastError: null,
      },
    });
  }

  /** Failed: try again at `nextAttemptAt`, or give up (`dead`). */
  static async markFailed(
    id: string,
    error: string,
    nextAttemptAt: Date | null,
  ) {
    await prisma.emailOutbox.update({
      where: { id },
      data: nextAttemptAt
        ? {
            attempts: { increment: 1 },
            nextAttemptAt,
            lockedUntil: null,
            lastError: error.slice(0, 1000),
          }
        : {
            status: "dead",
            attempts: { increment: 1 },
            payload: Prisma.DbNull,
            lockedUntil: null,
            lastError: error.slice(0, 1000),
          },
    });
  }

  /**
   * Gives up on the emails still waiting under keys that start with
   * `dedupePrefix`, so an old invitation link never goes out after a new one.
   * A row a sender holds right now may still go out: its link is dead by then.
   */
  static async cancelPending(
    dedupePrefix: string,
    reason: string,
    tx?: AppTransactionClient,
  ) {
    const { count } = await (tx ?? prisma).emailOutbox.updateMany({
      where: { status: "pending", dedupeKey: { startsWith: dedupePrefix } },
      data: { status: "dead", payload: Prisma.DbNull, lastError: reason },
    });
    return count;
  }
}
