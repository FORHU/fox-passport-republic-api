import { ServiceStatus } from "@prisma/client";
import { AppError } from "../../utils/errors";

/**
 * What a service's owner may do with its status. Admin review
 * (`POST /admin/services/:id/approve|reject`) is the only way a service
 * reaches `available` or `rejected` the first time; the owner's own `PUT`
 * used to accept any status, so `draft → available` skipped review.
 *
 * Once approved, the owner turns it on and off freely: available, paused and
 * archived. A draft or a rejected service is sent (back) for review, and a
 * service waiting for review can be pulled back to draft.
 */
const APPROVED: readonly ServiceStatus[] = [
  ServiceStatus.available,
  ServiceStatus.paused,
  ServiceStatus.archived,
];

const OWNER_MOVES: Record<ServiceStatus, readonly ServiceStatus[]> = {
  [ServiceStatus.draft]: [ServiceStatus.pending],
  [ServiceStatus.pending]: [ServiceStatus.draft],
  [ServiceStatus.rejected]: [ServiceStatus.pending, ServiceStatus.draft],
  [ServiceStatus.available]: APPROVED,
  [ServiceStatus.paused]: APPROVED,
  [ServiceStatus.archived]: APPROVED,
};

export function canOwnerMoveService(
  from: ServiceStatus,
  to: ServiceStatus,
): boolean {
  return from === to || OWNER_MOVES[from].includes(to);
}

/** Throws 403 `INVALID_STATUS_TRANSITION` for a move the owner can't make. */
export function assertOwnerServiceMove(
  from: ServiceStatus,
  to: ServiceStatus,
): void {
  if (canOwnerMoveService(from, to)) return;
  throw new AppError(
    from === ServiceStatus.pending ||
      from === ServiceStatus.draft ||
      from === ServiceStatus.rejected
      ? "This service needs approval before it can go live"
      : `A ${from} service can't be set to ${to}`,
    403,
    "INVALID_STATUS_TRANSITION",
  );
}

/**
 * The status a new service is saved with. A draft stays a draft; anything
 * else asked for on creation is sent for review — a listing nobody has
 * approved never starts out live (the web builder's "Active" choice included).
 */
export function ownerCreateStatus(requested?: ServiceStatus): ServiceStatus {
  if (!requested || requested === ServiceStatus.draft)
    return ServiceStatus.draft;
  return ServiceStatus.pending;
}

/** Whether `viewer` may see a service that isn't `available`. */
export function canSeeUnlistedService(
  service: { ownerId: string },
  viewer?: { userId: string; canReview: boolean } | null,
): boolean {
  return !!viewer && (viewer.userId === service.ownerId || viewer.canReview);
}
