import { AppError } from "../../utils/errors";
import { prisma, type AppTransactionClient } from "../../utils/prisma";

/**
 * A durable record of security-sensitive changes.
 *
 * Two properties matter more than completeness:
 *
 * **Refusals are recorded.** A log of what succeeded tells you the history; a
 * log of what was *attempted* tells you when someone tried to promote
 * themselves and was stopped. The second is the one worth having.
 *
 * **Writing it never fails the request.** An audit row that cannot be written
 * must not turn a completed privilege change into a 500 — the change already
 * happened, and losing the response would leave the caller believing it did
 * not. This is the same trade `invalidate.ts` makes for socket emits, for the
 * same reason. A failure here is logged loudly instead.
 */

export type AuditOutcome = "allowed" | "refused";

export interface AuditEntry {
  actorId: string;
  actorEmail: string;
  /** A verb a reader can scan: "systemRole.change", "roleType.change". */
  action: string;
  targetId: string;
  targetEmail?: string | null;
  outcome: AuditOutcome;
  metadata?: Record<string, unknown>;
}

const toRow = (entry: AuditEntry) => ({
  actorId: entry.actorId,
  actorEmail: entry.actorEmail,
  action: entry.action,
  targetId: entry.targetId,
  targetEmail: entry.targetEmail ?? null,
  outcome: entry.outcome,
  metadata: (entry.metadata ?? undefined) as never,
});

/**
 * `recordAudit` for what must not happen unrecorded: an admin reading a
 * private address (api#840). It throws when the row can't be written, so the
 * caller refuses instead of going on. Pass the transaction of the change the
 * entry describes, when there is one.
 */
export async function recordAuditOrRefuse(
  entry: AuditEntry,
  tx: AppTransactionClient = prisma,
): Promise<void> {
  try {
    await tx.auditLog.create({ data: toRow(entry) });
  } catch (e) {
    console.error(
      "AUDIT WRITE FAILED, REFUSED",
      entry.action,
      entry.targetId,
      e,
    );
    throw new AppError(
      "This can't be opened right now, because the access couldn't be recorded.",
      503,
      "AUDIT_UNAVAILABLE",
    );
  }
}

export async function recordAudit(entry: AuditEntry): Promise<void> {
  try {
    await prisma.auditLog.create({ data: toRow(entry) });
  } catch (e) {
    // Loudly, because a silent audit gap is worse than a noisy one.
    console.error("AUDIT WRITE FAILED", JSON.stringify(entry), e);
  }
}

/** Who made a change, as `req.user` carries it. */
export interface AuditActor {
  userId: string;
  email: string;
}

/**
 * An allowed configuration change: `metadata` carries `previous` and/or
 * `current` snapshots, so the history answers "what was it before" without
 * replaying anything. No actor (an internal caller, a seed) records nothing.
 */
export async function recordChange(
  actor: AuditActor | undefined,
  action: string,
  targetId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  if (!actor) return;
  await recordAudit({
    actorId: actor.userId,
    actorEmail: actor.email,
    action,
    targetId,
    outcome: "allowed",
    metadata,
  });
}

/**
 * `recordChange` for a caller that holds only the actor's id: a service a
 * booking or check-in flow calls, with no `req.user` in reach. The email is
 * looked up here, because the record must keep it after the account is gone.
 * An unknown id records nothing. Never throws, like `recordAudit`.
 */
export async function recordChangeBy(
  actorId: string,
  action: string,
  targetId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    const actor = await prisma.user.findUnique({
      where: { id: actorId },
      select: { email: true },
    });
    if (!actor) return;
    await recordChange(
      { userId: actorId, email: actor.email },
      action,
      targetId,
      metadata,
    );
  } catch (e) {
    console.error("AUDIT WRITE FAILED", action, targetId, e);
  }
}

/** Newest first: the change history of one record. */
export function listAuditForTarget(targetId: string, limit = 100) {
  return prisma.auditLog.findMany({
    where: { targetId },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
}
