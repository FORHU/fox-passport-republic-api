import { RoleType } from "@prisma/client";

/**
 * What each role is called to people (api#897). Notifications and messages
 * use these; `metadata.roleType` and API fields keep the raw code.
 */
export const ROLE_LABELS: Record<RoleType, string> = {
  venueFoxer: "Venue Foxer",
  eventFoxer: "Event Foxer",
  providerFoxer: "Provider Foxer",
  organizer: "Event Coordinator",
  investor: "Partner",
};

/** Roles folded into Provider Foxer (#228, #273) that older clients may send. */
const RETIRED_LABELS: Record<string, string> = {
  gearFoxer: "Gear Foxer",
  serviceFoxer: "Service Foxer",
  performerFoxer: "Performer Foxer",
};

/** The display name of [roleType]; an unknown code is returned as given. */
export function roleLabel(roleType: string): string {
  return (
    ROLE_LABELS[roleType as RoleType] ?? RETIRED_LABELS[roleType] ?? roleType
  );
}
