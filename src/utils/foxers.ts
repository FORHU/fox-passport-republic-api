import { RoleType, type SystemRole } from "@prisma/client";
import { can } from "../types/permissions";

/** The marketplace roles that make someone a Foxer, or a Partner. */
const FOXER_ROLES: RoleType[] = [
  RoleType.venueFoxer,
  RoleType.providerFoxer,
  RoleType.eventFoxer,
  RoleType.investor,
];

/**
 * A venue, provider or event Foxer, a Partner or an admin; everyone else is a
 * citizen. Between two citizens a private chat is voice only (api#657).
 */
export function isFoxer(user: {
  roleType?: RoleType[] | null;
  systemRole?: SystemRole | null;
}) {
  return (
    can({ systemRole: user.systemRole }, "chat:typed") ||
    !!user.roleType?.some((r) => FOXER_ROLES.includes(r))
  );
}
