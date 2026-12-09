import { PayoutStatus } from "@prisma/client";
import { conflict, notFound } from "../../utils/errors";
import { recordAudit, type AuditActor } from "../audit/audit.service";
import PayoutHoldRepo from "./payout-hold.repository";
import PayoutSvc from "./payout.service";

/**
 * Admin payout holds (api#609): pause sending money for one payout, or for
 * every payout to one account, over a fraud or compliance concern.
 *
 * - A hold never changes a payout, a balance or a ledger row. Sending checks
 *   for an active hold before it writes anything (PayoutSvc.attemptTransfer),
 *   so a held payout stays exactly as it was.
 * - A transfer already started when the hold is placed goes on; a hold
 *   can't reverse it.
 * - At most one active hold per payout and per account (database index). A
 *   payout is sent only when neither it nor its account is held, so
 *   releasing one hold never frees a payout another still covers.
 * - Releasing is idempotent, and sending again goes through the same claimed,
 *   idempotent transfer as any payout, so nothing is sent twice.
 * - Placing and releasing are audited: admin, reason, target, time. The
 *   payee sees only that a payout is on hold, never why, and is not notified.
 */
export default class PayoutHoldSvc {
  static async holdPayout(payoutId: string, reason: string, actor: AuditActor) {
    const payout = await PayoutHoldRepo.findPayout(payoutId);
    if (!payout) throw notFound("Payout");
    const audit = holdAudit(actor, "payout.hold.place", payout.providerId, {
      scope: "payout",
      payoutId,
      reason,
    });
    if (payout.status === PayoutStatus.paid) {
      await audit("refused", "already_paid");
      throw conflict(
        "This payout has already been sent, so it can't be held",
        "PAYOUT_ALREADY_PAID",
      );
    }
    const hold = await placeOnce(
      () =>
        PayoutHoldRepo.place({ payoutId, reason, placedById: actor.userId }),
      () => audit("refused", "already_held"),
      "This payout is already on hold",
    );
    await audit("allowed", undefined, { holdId: hold.id });
    return hold;
  }

  static async holdAccount(userId: string, reason: string, actor: AuditActor) {
    if (!(await PayoutHoldRepo.userExists(userId))) throw notFound("User");
    const audit = holdAudit(actor, "payout.hold.place", userId, {
      scope: "account",
      userId,
      reason,
    });
    const hold = await placeOnce(
      () => PayoutHoldRepo.place({ userId, reason, placedById: actor.userId }),
      () => audit("refused", "already_held"),
      "This account's payouts are already on hold",
    );
    await audit("allowed", undefined, { holdId: hold.id });
    return hold;
  }

  /** Releases a payout's hold, then sends it if nothing else holds it. */
  static async releasePayout(
    payoutId: string,
    note: string | null,
    actor: AuditActor,
  ) {
    const payout = await PayoutHoldRepo.findPayout(payoutId);
    if (!payout) throw notFound("Payout");
    const released = await PayoutHoldRepo.release(
      { payoutId },
      actor.userId,
      note,
    );
    const audit = holdAudit(actor, "payout.hold.release", payout.providerId, {
      scope: "payout",
      payoutId,
      ...(note ? { note } : {}),
    });
    if (!released) {
      await audit("refused", "not_held");
      throw conflict("This payout isn't on hold", "PAYOUT_NOT_HELD");
    }
    await audit("allowed", undefined, { holdId: released.id });
    const sent = await sendReleased({ id: payoutId });
    return { holdId: released.id, payoutsResumed: sent };
  }

  /** Releases an account's hold, then sends what nothing else holds. */
  static async releaseAccount(
    userId: string,
    note: string | null,
    actor: AuditActor,
  ) {
    if (!(await PayoutHoldRepo.userExists(userId))) throw notFound("User");
    const released = await PayoutHoldRepo.release(
      { userId },
      actor.userId,
      note,
    );
    const audit = holdAudit(actor, "payout.hold.release", userId, {
      scope: "account",
      userId,
      ...(note ? { note } : {}),
    });
    if (!released) {
      await audit("refused", "not_held");
      throw conflict(
        "This account's payouts aren't on hold",
        "PAYOUT_NOT_HELD",
      );
    }
    await audit("allowed", undefined, { holdId: released.id });
    const sent = await sendReleased({ providerId: userId });
    return { holdId: released.id, payoutsResumed: sent };
  }

  static async list(params: { active: boolean; page: number; limit: number }) {
    const { holds, total } = await PayoutHoldRepo.list(params);
    return {
      holds,
      pagination: {
        page: params.page,
        limit: params.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / params.limit)),
      },
    };
  }
}

/** One audit entry per attempt, allowed or refused. */
function holdAudit(
  actor: AuditActor,
  action: "payout.hold.place" | "payout.hold.release",
  targetId: string,
  metadata: Record<string, unknown>,
) {
  return (
    outcome: "allowed" | "refused",
    refusedBecause?: string,
    extra?: Record<string, unknown>,
  ) =>
    recordAudit({
      actorId: actor.userId,
      actorEmail: actor.email,
      action,
      targetId,
      outcome,
      metadata: {
        ...metadata,
        ...(extra ?? {}),
        ...(refusedBecause ? { refusedBecause } : {}),
      },
    });
}

/** Places a hold; a second active hold on the same target is refused. */
async function placeOnce<T>(
  place: () => Promise<T>,
  onDuplicate: () => Promise<void>,
  message: string,
): Promise<T> {
  try {
    return await place();
  } catch (e: unknown) {
    if ((e as { code?: string } | null)?.code === "P2002") {
      await onDuplicate();
      throw conflict(message, "PAYOUT_ALREADY_HELD");
    }
    throw e;
  }
}

/**
 * Sends the pending payouts a release freed: each still checks for any other
 * active hold when it is sent, and each send is claimed, so none goes twice.
 */
async function sendReleased(where: {
  id?: string;
  providerId?: string;
}): Promise<number> {
  const pending = await PayoutHoldRepo.pendingPayoutIds(where);
  let sent = 0;
  for (const p of pending) {
    if (await PayoutHoldRepo.isHeld(p.id, p.providerId)) continue;
    await PayoutSvc.fireTransfer(p.id);
    sent += 1;
  }
  return sent;
}
