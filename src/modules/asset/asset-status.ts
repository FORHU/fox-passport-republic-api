import { AssetStatus } from "@prisma/client";
import { AppError } from "../../utils/errors";

/**
 * What gear's owner may do with its status (api#745). Admin review
 * (`PATCH /admin/assets/:id/approve|reject`) is the only way gear reaches
 * `available` or `rejected` the first time; the owner's own create and `PUT`
 * used to accept any status, so `draft → available` skipped review. Same rule
 * as Services (service-status.ts) and Venues.
 *
 * Once approved, the owner turns it on and off freely: available, reserved and
 * archived. A draft or rejected listing is sent (back) for review, and one
 * waiting for review can be pulled back to draft.
 */
const APPROVED: readonly AssetStatus[] = [
  AssetStatus.available,
  AssetStatus.reserved,
  AssetStatus.archived,
];

const OWNER_MOVES: Record<AssetStatus, readonly AssetStatus[]> = {
  [AssetStatus.draft]: [AssetStatus.pending],
  [AssetStatus.pending]: [AssetStatus.draft],
  [AssetStatus.rejected]: [AssetStatus.pending, AssetStatus.draft],
  [AssetStatus.available]: APPROVED,
  [AssetStatus.reserved]: APPROVED,
  [AssetStatus.archived]: APPROVED,
};

export function canOwnerMoveAsset(from: AssetStatus, to: AssetStatus): boolean {
  return from === to || OWNER_MOVES[from].includes(to);
}

/** Throws 403 `INVALID_STATUS_TRANSITION` for a move the owner can't make. */
export function assertOwnerAssetMove(from: AssetStatus, to: AssetStatus): void {
  if (canOwnerMoveAsset(from, to)) return;
  throw new AppError(
    from === AssetStatus.pending ||
      from === AssetStatus.draft ||
      from === AssetStatus.rejected
      ? "This gear needs approval before it can go live"
      : `A ${from} listing can't be set to ${to}`,
    403,
    "INVALID_STATUS_TRANSITION",
  );
}

/**
 * The status new gear is saved with. A draft stays a draft; anything else
 * asked for on creation is sent for review, so unapproved gear never starts
 * out live.
 */
export function ownerCreateAssetStatus(requested?: AssetStatus): AssetStatus {
  if (!requested || requested === AssetStatus.draft) return AssetStatus.draft;
  return AssetStatus.pending;
}
