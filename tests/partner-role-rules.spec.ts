import { describe, it, expect, vi, beforeEach } from "vitest";
import { RoleApplicationType, RoleType } from "@prisma/client";

/**
 * api#537 phase 2: an Investor is a Provider Foxer that also funds, and an
 * Investor can't also be a Venue Foxer or Event Foxer. Accounts that held both
 * before the rule keep them; only a change that creates the conflict is
 * refused.
 */

const findUserById = vi.fn();
const findPendingRequest = vi.fn();
const createRequest = vi.fn();

vi.mock("../src/utils/prisma", () => ({ prisma: {} }));
vi.mock("../src/modules/users/users.repository", () => ({
  default: { findUserById: (...a: unknown[]) => findUserById(...a) },
}));
vi.mock("../src/modules/role-request/role-request.repository", () => ({
  default: {
    findPendingRequest: (...a: unknown[]) => findPendingRequest(...a),
    createRequest: (...a: unknown[]) => createRequest(...a),
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: {},
}));

import {
  INVESTOR_EXCLUSIVE,
  INVESTOR_NEEDS_PROVIDER,
  COORDINATOR_IS_A_SPECIALTY,
  hasApprovedCoordinatorClearance,
  holdsCoordinatorSpecialty,
  isEventCoordinator,
  partnerRoleChangeError,
  picksCoordinatorSpecialty,
} from "../src/utils/partner-role-rules";
import RoleRequestService from "../src/modules/role-request/role-request.service";

describe("partnerRoleChangeError", () => {
  it("needs Provider for Investor", () => {
    expect(partnerRoleChangeError([], ["investor"])).toBe(
      INVESTOR_NEEDS_PROVIDER,
    );
    expect(
      partnerRoleChangeError(["providerFoxer"], ["providerFoxer", "investor"]),
    ).toBeNull();
  });

  it("refuses removing Provider from an Investor", () => {
    expect(
      partnerRoleChangeError(["providerFoxer", "investor"], ["investor"]),
    ).toBe(INVESTOR_NEEDS_PROVIDER);
  });

  it.each(["venueFoxer", "eventFoxer"])(
    "refuses a new mix of Investor and %s, either way round",
    (owner) => {
      expect(
        partnerRoleChangeError(
          ["providerFoxer", "investor"],
          ["providerFoxer", "investor", owner],
        ),
      ).toBe(INVESTOR_EXCLUSIVE);
      expect(
        partnerRoleChangeError(
          ["providerFoxer", owner],
          ["providerFoxer", owner, "investor"],
        ),
      ).toBe(INVESTOR_EXCLUSIVE);
    },
  );

  it("leaves an account that already mixed them as it was", () => {
    const before = ["providerFoxer", "investor", "venueFoxer"];
    expect(
      partnerRoleChangeError(before, [...before, "eventFoxer"]),
    ).toBeNull();
  });
});

describe("applying for a role", () => {
  beforeEach(() => {
    findUserById.mockReset();
    findPendingRequest.mockReset().mockResolvedValue(null);
    createRequest.mockReset().mockResolvedValue({ id: "req-1" });
  });

  const apply = (roles: string[], roleType: RoleType) => {
    findUserById.mockResolvedValue({ id: "u1", roleType: roles });
    return RoleRequestService.submitApplication("u1", roleType, {});
  };

  it("refuses Investor until the account is a Provider", async () => {
    await expect(apply([], RoleType.investor)).rejects.toThrow(
      INVESTOR_NEEDS_PROVIDER,
    );
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("accepts Investor from a Provider", async () => {
    await expect(apply(["providerFoxer"], RoleType.investor)).resolves.toEqual({
      id: "req-1",
    });
  });

  it("refuses Investor from a Venue Foxer, and Event Foxer from an Investor", async () => {
    await expect(
      apply(["providerFoxer", "venueFoxer"], RoleType.investor),
    ).rejects.toThrow(INVESTOR_EXCLUSIVE);
    await expect(
      apply(["providerFoxer", "investor"], RoleType.eventFoxer),
    ).rejects.toThrow(INVESTOR_EXCLUSIVE);
    expect(createRequest).not.toHaveBeenCalled();
  });
});

// api#527: Event Coordinator is a Provider with the event_coordinators specialty.
describe("Event Coordinator as a Provider specialty", () => {
  const tag = { roleType: "providerFoxer", category: "event_coordinators" };

  // api#608: and an approved application with a valid clearance.
  const approved = [
    {
      status: "approved",
      roleType: "eventCoordinator",
      organizerApplication: {
        backgroundClearanceFile: { uploadedBy: "u1", deletedAt: null },
      },
      providerFoxerApplication: null,
    },
  ];

  it("is an approved Provider holding the specialty, and nothing less", () => {
    expect(
      isEventCoordinator({
        id: "u1",
        roleType: ["providerFoxer"],
        foxerSpecializations: [tag],
        roleRequests: approved,
      }),
    ).toBe(true);
    expect(
      isEventCoordinator({
        id: "u1",
        roleType: ["providerFoxer"],
        foxerSpecializations: [],
        roleRequests: approved,
      }),
    ).toBe(false);
    expect(
      isEventCoordinator({
        id: "u1",
        roleType: [],
        foxerSpecializations: [tag],
        roleRequests: approved,
      }),
    ).toBe(false);
    expect(
      isEventCoordinator({
        id: "u1",
        roleType: ["providerFoxer"],
        foxerSpecializations: [
          { roleType: "organizer", category: "event_coordinators" },
        ],
        roleRequests: approved,
      }),
    ).toBe(false);
    expect(isEventCoordinator(null)).toBe(false);
  });

  it("needs the approval: the specialty alone (earned or declared) is not enough", () => {
    const provider = {
      id: "u1",
      roleType: ["providerFoxer"],
      foxerSpecializations: [tag],
    };
    expect(isEventCoordinator({ ...provider, roleRequests: [] })).toBe(false);
    expect(isEventCoordinator(provider)).toBe(false);
    // The clearance must be the applicant's own, and not deleted.
    expect(
      hasApprovedCoordinatorClearance({
        id: "someone-else",
        roleRequests: approved,
      }),
    ).toBe(false);
    expect(
      hasApprovedCoordinatorClearance({
        id: "u1",
        roleRequests: [
          {
            ...approved[0],
            organizerApplication: {
              backgroundClearanceFile: {
                uploadedBy: "u1",
                deletedAt: new Date(),
              },
            },
          },
        ],
      }),
    ).toBe(false);
    expect(
      hasApprovedCoordinatorClearance({
        id: "u1",
        roleRequests: [{ ...approved[0], status: "rejected" }],
      }),
    ).toBe(false);
    // An organizer request's clearance never counts through another type.
    expect(
      hasApprovedCoordinatorClearance({
        id: "u1",
        roleRequests: [{ ...approved[0], roleType: "investor" }],
      }),
    ).toBe(false);
  });

  it("keeps the specialty test on its own, for ending Appointments as before", () => {
    expect(
      holdsCoordinatorSpecialty({
        roleType: ["providerFoxer"],
        foxerSpecializations: [tag],
      }),
    ).toBe(true);
    expect(
      holdsCoordinatorSpecialty({ roleType: [], foxerSpecializations: [tag] }),
    ).toBe(false);
  });

  it("spots the specialty wherever a Provider application names it", () => {
    expect(
      picksCoordinatorSpecialty({
        specializations: ["dj", "event_coordinators"],
      }),
    ).toBe(true);
    expect(
      picksCoordinatorSpecialty({ mainSpecialty: "event_coordinators" }),
    ).toBe(true);
    expect(
      picksCoordinatorSpecialty({
        specialtyDetails: [{ slug: "event_coordinators" }],
      }),
    ).toBe(true);
    expect(picksCoordinatorSpecialty({ specializations: ["dj"] })).toBe(false);
  });

  it("sends a non-Provider's Event Coordinator application to the Provider application", async () => {
    findUserById.mockResolvedValue({ id: "u1", roleType: [] });
    findPendingRequest.mockResolvedValue(null);
    await expect(
      RoleRequestService.submitApplication("u1", RoleApplicationType.eventCoordinator, {}),
    ).rejects.toThrow(COORDINATOR_IS_A_SPECIALTY);
  });
});
