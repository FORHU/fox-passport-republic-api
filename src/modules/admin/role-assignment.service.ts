import { AppError } from "../../utils/errors";
import { RoleType, SystemRole } from "@prisma/client";
import { userCache } from "../../utils/cache-namespaces";
import { prisma } from "../../utils/prisma";
import { recordAudit } from "../audit/audit.service";
import { revokeAllSessions } from "../auth/sessions.service";
import AppointmentService from "../appointment/appointment.service";
import AdminSvc from "./admin.service";
import {
  COORDINATOR_SPECIALTY_SELECT,
  INVESTOR_EXCLUSIVE,
  holdsCoordinatorSpecialty,
  lacksProviderForInvestor,
  mixesInvestorAndOwner,
} from "../../utils/partner-role-rules";
import {
  announceAdminQueueChanged,
  announceToUser,
} from "../../infrastructure/socket/invalidate";

/**
 * Both role changes tell the same three parties, so they say it once here.
 *
 * `roles` maps to the shared `["me"]` profile key - the person's own screen
 * updates without waiting for the poll, and since their sessions were just
 * revoked they will be re-authenticating shortly anyway. The admin console's
 * user list is stale too, hence the queue retire.
 */
async function announceRoleChange(targetId: string): Promise<void> {
  announceToUser(targetId, "roles");
  announceAdminQueueChanged();
  await AdminSvc.invalidateQueues();
}

/**
 * Changing what a person *is*.
 *
 * This is the only write in the system that hands out capability directly, so
 * it is the one with the most rules around it. Three of them are worth stating
 * because each closes a specific way this goes wrong:
 *
 * **Nobody changes their own authorization state.** Not the system role, not
 * the role types. An administrator who needs a foxer role asks another
 * administrator, exactly as they would to be promoted. Without this an admin
 * can grant themselves `template:manage` and there is no second pair of eyes on
 * any privilege change.
 *
 * **The last administrator cannot be demoted.** Otherwise the console locks
 * everyone out permanently and the only way back is a hand-written UPDATE
 * against production.
 *
 * **Sessions are revoked on success.** Authorization is derived from the
 * verified token's claims, not from a database read, so a demoted admin keeps
 * admin until their access token expires. Revoking the refresh tokens bounds
 * that to the access-token lifetime and forces fresh claims. It is the same
 * mechanism a password change already uses.
 */

export class RoleAssignmentError extends AppError {
  constructor(
    message: string,
    readonly reason: string,
    status = 400,
  ) {
    super(message, status);
  }
}

interface Actor {
  userId: string;
  email: string;
}

const SYSTEM_ROLES = new Set<string>(Object.values(SystemRole));
const ROLE_TYPES = new Set<string>(Object.values(RoleType));

async function loadTarget(id: string) {
  const target = await prisma.user.findUnique({
    where: { id },
    select: { id: true, email: true, systemRole: true, roleType: true },
  });
  if (!target) {
    throw new RoleAssignmentError("User not found", "target_missing", 404);
  }
  return target;
}

/** Records the refusal before throwing, so attempts are visible, not just changes. */
async function refuse(
  actor: Actor,
  action: string,
  targetId: string,
  targetEmail: string | null,
  reason: string,
  message: string,
  metadata: Record<string, unknown> = {},
  status = 400,
): Promise<never> {
  await recordAudit({
    actorId: actor.userId,
    actorEmail: actor.email,
    action,
    targetId,
    targetEmail,
    outcome: "refused",
    metadata: { reason, ...metadata },
  });
  throw new RoleAssignmentError(message, reason, status);
}

/**
 * Adds the admin's reason for a role change to its audit entry (api#608):
 * trimmed, and left out entirely when omitted or blank, never stored as "".
 * Kept as `adminReason` because refusals already use `reason` for their code.
 */
export function withAdminReason(
  metadata: Record<string, unknown>,
  adminReason?: string | null,
): Record<string, unknown> {
  const trimmed = adminReason?.trim();
  return trimmed ? { ...metadata, adminReason: trimmed } : metadata;
}

export default class RoleAssignmentSvc {
  static async changeSystemRole(
    actor: Actor,
    targetId: string,
    nextRole: string,
    adminReason?: string,
  ) {
    const action = "systemRole.change";

    if (!SYSTEM_ROLES.has(nextRole)) {
      await refuse(
        actor,
        action,
        targetId,
        null,
        "unknown_role",
        `"${nextRole}" is not a system role`,
        { attempted: nextRole },
      );
    }

    const target = await loadTarget(targetId);
    const previous = target.systemRole;

    if (target.id === actor.userId) {
      await refuse(
        actor,
        action,
        target.id,
        target.email,
        "self_change",
        "You cannot change your own system role",
        { previous, attempted: nextRole },
      );
    }

    if (previous === nextRole) {
      // Announced even when nothing changed, as the controller did: an admin
      // who clicked deserves to see the list settle either way.
      await announceRoleChange(target.id);
      return { target, previous, changed: false as const };
    }

    // Only when demoting the last one — promoting never reduces the count.
    if (previous === SystemRole.admin) {
      const admins = await prisma.user.count({
        where: { systemRole: SystemRole.admin },
      });
      if (admins <= 1) {
        await refuse(
          actor,
          action,
          target.id,
          target.email,
          "last_admin",
          "This is the only administrator left — promote someone else first",
          { previous, attempted: nextRole },
        );
      }
    }

    const updated = await prisma.user.update({
      where: { id: target.id },
      data: {
        systemRole: nextRole as SystemRole,
        // Any address they had open closes with the role, for good (api#840).
        ...(previous === SystemRole.admin && {
          placeAddressGrants: {
            updateMany: {
              where: { revokedAt: null },
              data: { revokedAt: new Date() },
            },
          },
        }),
      },
      select: { id: true, email: true, systemRole: true, roleType: true },
    });
    // A role change is what the public foxer listings filter on.
    await userCache.invalidateAll();

    const revoked = await revokeAllSessions(target.id);

    await recordAudit({
      actorId: actor.userId,
      actorEmail: actor.email,
      action,
      targetId: target.id,
      targetEmail: target.email,
      outcome: "allowed",
      metadata: withAdminReason(
        { previous, next: nextRole, sessionsRevoked: revoked },
        adminReason,
      ),
    });

    await announceRoleChange(updated.id);
    return { target: updated, previous, changed: true as const };
  }

  static async changeRoleTypes(
    actor: Actor,
    targetId: string,
    nextRoles: string[],
    adminReason?: string,
  ) {
    const action = "roleType.change";
    const unique = [...new Set(nextRoles)];

    const unknown = unique.filter((r) => !ROLE_TYPES.has(r));
    if (unknown.length > 0) {
      await refuse(
        actor,
        action,
        targetId,
        null,
        "unknown_role_type",
        `Not a role type: ${unknown.join(", ")}`,
        { attempted: unique },
      );
    }

    const target = await loadTarget(targetId);
    const previous = target.roleType;

    if (target.id === actor.userId) {
      await refuse(
        actor,
        action,
        target.id,
        target.email,
        "self_change",
        "You cannot change your own roles",
        { previous, attempted: unique },
      );
    }

    // Event Coordinator (`organizer`) is a Provider who runs an event when its
    // Event Foxer is absent, granted only by approving that application (its
    // background clearance is the point). An admin can't hand it out here
    // (api#463); someone who already holds it keeps it, and it can be removed.
    const added = unique.filter((r) => !previous.includes(r as RoleType));
    if (added.includes(RoleType.organizer)) {
      await refuse(
        actor,
        action,
        target.id,
        target.email,
        "not_admin_assignable",
        "Event Coordinator can't be assigned here. It comes from an approved Event Coordinator application.",
        { previous, attempted: unique },
      );
    }

    // Partner role rules (api#537). The database holds both as well
    // (api#628); refusing here first gives a clear message and an audit row.
    if (lacksProviderForInvestor(unique)) {
      await refuse(
        actor,
        action,
        target.id,
        target.email,
        "investor_needs_provider",
        "An Investor must also hold Provider Foxer. Keep Provider Foxer, or remove Investor too.",
        { previous, attempted: unique },
      );
    }
    if (mixesInvestorAndOwner(unique)) {
      await refuse(
        actor,
        action,
        target.id,
        target.email,
        "investor_exclusive",
        INVESTOR_EXCLUSIVE,
        { previous, attempted: unique },
      );
    }

    const updated = await prisma.user.update({
      where: { id: target.id },
      data: { roleType: unique as RoleType[] },
      select: { id: true, email: true, systemRole: true, roleType: true },
    });
    // A role change is what the public foxer listings filter on.
    await userCache.invalidateAll();

    // Losing a role ends the teams that depended on it — see ADR 0005. An
    // Organizer's own Appointments end; a Mayor's or Event Owner's teams end
    // with the role that made them one.
    const lost = (role: RoleType) =>
      previous.includes(role) && !unique.includes(role);
    // Coordinators are Providers with a specialty (api#527). Their
    // Appointments end when they stop being one: losing Provider does that.
    // Removing only the legacy `organizer` role tidies it up and leaves a
    // Provider who holds the specialty a Coordinator, Appointments and all.
    if (lost(RoleType.organizer) || lost(RoleType.providerFoxer)) {
      // The specialty test, not the full approval check (api#608): ending
      // Appointments follows losing Provider or the specialty, as before, so
      // existing Appointments aren't ended by the stricter rule for new ones.
      const stillCoordinator = holdsCoordinatorSpecialty({
        roleType: unique,
        foxerSpecializations: await prisma.foxerSpecialization.findMany({
          where: { userId: target.id, ...COORDINATOR_SPECIALTY_SELECT.where },
          select: COORDINATOR_SPECIALTY_SELECT.select,
        }),
      });
      if (!stillCoordinator) {
        await AppointmentService.endForRevokedOrganizer(
          target.id,
          actor.userId,
        );
      }
    }
    await AppointmentService.endForRevokedOwner(
      target.id,
      {
        venueFoxer: lost(RoleType.venueFoxer),
        eventFoxer: lost(RoleType.eventFoxer),
      },
      actor.userId,
    );

    const revoked = await revokeAllSessions(target.id);

    await recordAudit({
      actorId: actor.userId,
      actorEmail: actor.email,
      action,
      targetId: target.id,
      targetEmail: target.email,
      outcome: "allowed",
      metadata: withAdminReason(
        { previous, next: unique, sessionsRevoked: revoked },
        adminReason,
      ),
    });

    await announceRoleChange(updated.id);
    return { target: updated, previous };
  }
}
