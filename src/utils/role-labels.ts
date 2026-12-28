import { RoleApplicationType, RoleType } from "@prisma/client";

/**
 * What each role is called to people (api#897). Notifications and messages
 * use these; `metadata.roleType` and API fields keep the raw code.
 */
export const ROLE_LABELS: Record<RoleType, string> = {
  venueFoxer: "Venue Foxer",
  eventFoxer: "Event Foxer",
  providerFoxer: "Provider Foxer",
  investor: "Partner",
};

const APPLICATION_LABELS: Record<RoleApplicationType, string> = {
  venueFoxer: "Venue Foxer",
  eventFoxer: "Event Foxer",
  providerFoxer: "Provider Foxer",
  eventCoordinator: "Event Coordinator",
  investor: "Partner",
};

/** Roles folded into Provider Foxer (#228, #273) that older clients may send. */
const RETIRED_LABELS: Record<string, string> = {
  // Historical API payloads and audit entries, never a current account role.
  organizer: "Event Coordinator",
  gearFoxer: "Gear Foxer",
  serviceFoxer: "Service Foxer",
  performerFoxer: "Performer Foxer",
};

/** The display name of [roleType]; an unknown code is returned as given. */
export function roleLabel(roleType: string): string {
  return (
    ROLE_LABELS[roleType as RoleType] ??
    APPLICATION_LABELS[roleType as RoleApplicationType] ??
    RETIRED_LABELS[roleType] ??
    roleType
  );
}
