import { RoleType } from "@prisma/client";

/**
 * The partner role rules (api#537 phase 2, replacing ADR 0012):
 *
 * 1. An Investor is a Provider Foxer that also funds, so every account holding
 *    `investor` also holds `providerFoxer`.
 * 2. An Investor can't also be a Venue Foxer or an Event Foxer, either way
 *    round.
 *
 * The database holds rule 1 as a CHECK constraint (`users_investor_is_provider`).
 * Rule 2 lives here only: accounts that held both before the rule keep them
 * until the team settles them, and a CHECK constraint would block every update
 * of those rows. So rule 2 refuses only a change that would create the
 * conflict, never one that leaves an existing conflict as it was.
 */

/** Roles an Investor can't hold at the same time. */
export const INVESTOR_EXCLUSIVE_WITH: readonly RoleType[] = [
  RoleType.venueFoxer,
  RoleType.eventFoxer,
];

export const INVESTOR_NEEDS_PROVIDER =
  "An Investor is a Provider Foxer that also funds. Become a Provider Foxer first.";

export const INVESTOR_EXCLUSIVE =
  "An account can't be an Investor and a Venue Foxer or Event Foxer at the same time.";

const holds = (roles: readonly string[], role: RoleType) =>
  roles.includes(role);

/** Rule 1 broken: holds `investor` without `providerFoxer`. */
export const lacksProviderForInvestor = (roles: readonly string[]) =>
  holds(roles, RoleType.investor) && !holds(roles, RoleType.providerFoxer);

/** Rule 2 broken: holds `investor` with `venueFoxer` or `eventFoxer`. */
export const mixesInvestorAndOwner = (roles: readonly string[]) =>
  holds(roles, RoleType.investor) &&
  INVESTOR_EXCLUSIVE_WITH.some((r) => holds(roles, r));

/**
 * Why changing an account's roles from `before` to `after` breaks the rules,
 * or null. Rule 2 counts only when the change creates the conflict.
 */
export function partnerRoleChangeError(
  before: readonly string[],
  after: readonly string[],
): string | null {
  if (lacksProviderForInvestor(after)) return INVESTOR_NEEDS_PROVIDER;
  if (mixesInvestorAndOwner(after) && !mixesInvestorAndOwner(before)) {
    return INVESTOR_EXCLUSIVE;
  }
  return null;
}
