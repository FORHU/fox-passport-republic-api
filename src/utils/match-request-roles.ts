import { RoleType, SystemRole } from "@prisma/client";

/**
 * Who takes part in a match request (api#608; FoxPassport requirements 13a,
 * 13b, rmValdez 2026-12-04). A match request is a Citizen asking an Event
 * Foxer for an experience:
 *
 * | Account                                         | Send | Receive |
 * |-------------------------------------------------|------|---------|
 * | Citizen (`user`, no supply role)                | yes  | no      |
 * | Event Foxer                                     | no   | yes     |
 * | Venue Foxer, Provider Foxer (any specialty,     | no   | no      |
 * | incl. Event Coordinator and Investor), admins   |      |         |
 *
 * Both are answered from the accounts as stored, never from the request.
 */

/**
 * Supply roles that rule out sending. `investor` is listed although every
 * Investor is also a Provider (ADR 0013): defense in depth, should that rule
 * ever change.
 */
const NOT_A_CITIZEN: readonly RoleType[] = [
  RoleType.eventFoxer,
  RoleType.venueFoxer,
  RoleType.providerFoxer,
  RoleType.investor,
];

type Account = {
  systemRole: string;
  roleType: readonly string[];
};

export const ONLY_CITIZENS_SEND =
  "Only Citizens can send match requests. Accounts with a Foxer or admin role can't.";

export const ONLY_EVENT_FOXERS_RECEIVE =
  "Match requests can only be sent to Event Foxers.";

/** A Citizen: a plain `user`, holding no supply role. */
export function maySendMatchRequest(account: Account): boolean {
  return (
    account.systemRole === SystemRole.user &&
    !account.roleType.some((r) => NOT_A_CITIZEN.includes(r as RoleType))
  );
}

/** An Event Foxer. */
export function mayReceiveMatchRequest(
  account: Pick<Account, "roleType">,
): boolean {
  return account.roleType.includes(RoleType.eventFoxer);
}
