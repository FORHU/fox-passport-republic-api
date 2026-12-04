import { Prisma, RequestStatus, RoleType } from "@prisma/client";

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
 * Event Coordinator is a Provider specialty (api#527, ADR 0005 as updated).
 * Someone may be appointed to help run a Venue or Event only when all three
 * hold (api#608):
 *
 * 1. they are a Provider Foxer;
 * 2. they hold the `event_coordinators` specialty (removing it ends their
 *    Appointments, as before);
 * 3. an approved application of theirs carries a valid background clearance:
 *    an Event Coordinator (`organizer`) application, or a Provider application
 *    that picked `event_coordinators`. Valid means the clearance that
 *    application itself points to, uploaded by the applicant and not deleted.
 *
 * The specialty alone is not enough: before api#608 it could be earned from
 * completed bookings and reviews, skipping the clearance. Having the
 * specialty, being approved, and holding an Appointment for one event are
 * three different things; only an Appointment grants authority over an event.
 * The legacy `organizer` RoleType grants nothing and is kept only for app
 * versions that still read it, until it leaves the enum.
 */
export const EVENT_COORDINATOR_SPECIALTY = "event_coordinators";

type ClearanceFile = { uploadedBy: string | null; deletedAt: Date | null };

type CoordinatorApproval = {
  status: string;
  roleType: string;
  organizerApplication?: {
    backgroundClearanceFile: ClearanceFile | null;
  } | null;
  providerFoxerApplication?: {
    specializations: readonly string[];
    backgroundClearanceFile: ClearanceFile | null;
  } | null;
};

type CoordinatorFields = {
  id: string;
  roleType: readonly string[];
  foxerSpecializations?: readonly { roleType: string; category: string }[];
  roleRequests?: readonly CoordinatorApproval[];
};

/** The clearance an approved request's own application points to, if any. */
function approvedClearance(r: CoordinatorApproval): ClearanceFile | null {
  if (r.status !== RequestStatus.approved) return null;
  if (r.roleType === RoleType.organizer) {
    return r.organizerApplication?.backgroundClearanceFile ?? null;
  }
  if (
    r.roleType === RoleType.providerFoxer &&
    r.providerFoxerApplication?.specializations.includes(
      EVENT_COORDINATOR_SPECIALTY,
    )
  ) {
    return r.providerFoxerApplication.backgroundClearanceFile ?? null;
  }
  return null;
}

/** Whether an approved application of theirs carries a valid clearance. */
export function hasApprovedCoordinatorClearance(
  person: Pick<CoordinatorFields, "id" | "roleRequests">,
): boolean {
  return (person.roleRequests ?? []).some((r) => {
    const file = approvedClearance(r);
    return !!file && file.deletedAt === null && file.uploadedBy === person.id;
  });
}

/**
 * Conditions 1 and 2 only: a Provider holding the specialty. Not enough to be
 * appointed; used where losing it must end Appointments exactly as before.
 */
export function holdsCoordinatorSpecialty(
  person: Pick<CoordinatorFields, "roleType" | "foxerSpecializations">,
): boolean {
  return (
    person.roleType.includes(RoleType.providerFoxer) &&
    (person.foxerSpecializations ?? []).some(
      (s) =>
        s.roleType === RoleType.providerFoxer &&
        s.category === EVENT_COORDINATOR_SPECIALTY,
    )
  );
}

/** All three conditions: may be appointed, or accept or renew a place. */
export function isEventCoordinator<T extends CoordinatorFields>(
  person: T | null | undefined,
): person is T {
  return (
    !!person &&
    holdsCoordinatorSpecialty(person) &&
    hasApprovedCoordinatorClearance(person)
  );
}

/** The specialty filter for loading what `isEventCoordinator` reads. */
export const COORDINATOR_SPECIALTY_SELECT = {
  where: {
    roleType: RoleType.providerFoxer,
    category: EVENT_COORDINATOR_SPECIALTY,
  },
  select: { roleType: true, category: true },
} as const;

const CLEARANCE_FILE_SELECT = {
  select: { uploadedBy: true, deletedAt: true },
} satisfies Prisma.FileDefaultArgs;

/**
 * The approved applications `isEventCoordinator` reads (load it as the user's
 * `roleRequests`). The `where` narrows to approved Coordinator applications
 * with a clearance; the uploader and deletion are checked in code, since a
 * query can't compare the file's uploader with the user.
 */
export const COORDINATOR_APPROVAL_SELECT = {
  where: {
    status: RequestStatus.approved,
    OR: [
      {
        roleType: RoleType.organizer,
        organizerApplication: {
          is: { backgroundClearanceFileId: { not: null } },
        },
      },
      {
        roleType: RoleType.providerFoxer,
        providerFoxerApplication: {
          is: {
            specializations: { has: EVENT_COORDINATOR_SPECIALTY },
            backgroundClearanceFileId: { not: null },
          },
        },
      },
    ],
  },
  select: {
    status: true,
    roleType: true,
    organizerApplication: {
      select: { backgroundClearanceFile: CLEARANCE_FILE_SELECT },
    },
    providerFoxerApplication: {
      select: {
        specializations: true,
        backgroundClearanceFile: CLEARANCE_FILE_SELECT,
      },
    },
  },
} satisfies Prisma.User$roleRequestsArgs;

/** Everything `isEventCoordinator` reads, as a Prisma user `select`. */
export const COORDINATOR_USER_SELECT = {
  id: true,
  roleType: true,
  foxerSpecializations: COORDINATOR_SPECIALTY_SELECT,
  roleRequests: COORDINATOR_APPROVAL_SELECT,
} satisfies Prisma.UserSelect;

export const COORDINATOR_NOT_APPROVED =
  "Event coordinators needs an approved Event Coordinator application with a background clearance.";

/** A second Event Coordinator application from an approved one (api#614). */
export const ALREADY_A_COORDINATOR =
  "You're already an approved Event Coordinator.";

export const COORDINATOR_IS_A_SPECIALTY =
  "Event Coordinator is a Provider specialty. Apply as a Provider Foxer and pick Event coordinators.";

export const COORDINATOR_ONLY_BY_APPLICATION =
  "Event coordinators comes with a background clearance check. Add it through the Event Coordinator application.";

export const COORDINATOR_NEEDS_CLEARANCE =
  "Event coordinators see guest lists and sales, so a background clearance is required.";

/** Whether a Provider application picks the Event coordinators specialty. */
export function picksCoordinatorSpecialty(data: Record<string, unknown>) {
  const slugs = [
    ...(Array.isArray(data.specializations) ? data.specializations : []),
    data.mainSpecialty,
    ...(Array.isArray(data.specialtyDetails)
      ? data.specialtyDetails.map((d) => (d as { slug?: unknown })?.slug)
      : []),
  ];
  return slugs.some((s) => s === EVENT_COORDINATOR_SPECIALTY);
}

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
