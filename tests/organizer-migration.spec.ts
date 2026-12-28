import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * api#614: approving an Event Coordinator application makes a Provider with
 * the event_coordinators specialty and never grants the legacy `organizer`
 * role. Applying again is refused only for an approved Coordinator, so a
 * legacy holder without an approved clearance can still apply (api#608).
 */

const userUpdate = vi.fn();
const createMany = vi.fn();
const findRequestById = vi.fn();
const updateRequestStatus = vi.fn();
const findUserById = vi.fn();
const findCoordinatorApproval = vi.fn();

vi.mock("../src/utils/prisma", () => ({
  prisma: {
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        user: { update: (...a: unknown[]) => userUpdate(...a) },
        foxerSpecialization: {
          createMany: (...a: unknown[]) => createMany(...a),
        },
      }),
  },
}));
vi.mock("../src/modules/users/users.repository", () => ({
  default: { findUserById: (...a: unknown[]) => findUserById(...a) },
}));
vi.mock("../src/modules/role-request/role-request.repository", () => ({
  default: {
    findRequestById: (...a: unknown[]) => findRequestById(...a),
    updateRequestStatus: (...a: unknown[]) => updateRequestStatus(...a),
    findCoordinatorApproval: (...a: unknown[]) => findCoordinatorApproval(...a),
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn() },
}));

import { RoleApplicationType, RoleType } from "@prisma/client";
import RoleRequestService from "../src/modules/role-request/role-request.service";
import {
  ALREADY_A_COORDINATOR,
  COORDINATOR_IS_A_SPECIALTY,
} from "../src/utils/partner-role-rules";

const pushed = () =>
  userUpdate.mock.calls.map(
    (c) =>
      (c[0] as { data: { roleType: { push: string } } }).data.roleType.push,
  );

describe("approving an Event Coordinator application", () => {
  beforeEach(() => {
    userUpdate.mockReset();
    createMany.mockReset();
    findRequestById.mockReset();
    updateRequestStatus.mockReset().mockResolvedValue({ id: "req-1" });
  });

  const request = (held: string[]) => ({
    id: "req-1",
    userId: "user-1",
    roleType: "eventCoordinator",
    status: "pending",
    user: { roleType: held },
    organizerApplication: { specializations: ["wedding", "indoor"] },
  });

  it("never grants the organizer role", async () => {
    findRequestById.mockResolvedValue(request(["providerFoxer"]));
    await RoleRequestService.reviewApplication("req-1", "admin-1", "approved");
    expect(pushed()).not.toContain("organizer");
  });

  it("makes a non-Provider a Provider, still without organizer", async () => {
    findRequestById.mockResolvedValue(request([]));
    await RoleRequestService.reviewApplication("req-1", "admin-1", "approved");
    expect(pushed()).toEqual(["providerFoxer"]);
  });

  it("adds the event_coordinators specialty under providerFoxer", async () => {
    findRequestById.mockResolvedValue(request(["providerFoxer"]));
    await RoleRequestService.reviewApplication("req-1", "admin-1", "approved");
    const rows = createMany.mock.calls.flatMap(
      (c) => (c[0] as { data: { roleType: string; category: string }[] }).data,
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        roleType: "providerFoxer",
        category: "event_coordinators",
      }),
    );
  });

  it("keeps the event kinds it covers tagged eventCoordinator, out of Provider specialties", async () => {
    findRequestById.mockResolvedValue(request(["providerFoxer"]));
    await RoleRequestService.reviewApplication("req-1", "admin-1", "approved");
    const rows = createMany.mock.calls.flatMap(
      (c) => (c[0] as { data: { roleType: string; category: string }[] }).data,
    );
    for (const category of ["wedding", "indoor"]) {
      expect(rows).toContainEqual(
        expect.objectContaining({ roleType: "eventCoordinator", category }),
      );
      expect(rows).not.toContainEqual(
        expect.objectContaining({ roleType: "providerFoxer", category }),
      );
    }
  });

  it("still grants other roles as before", async () => {
    findRequestById.mockResolvedValue({
      ...request([]),
      roleType: "eventFoxer",
      organizerApplication: null,
      eventFoxerApplication: { specializations: [] },
    });
    await RoleRequestService.reviewApplication("req-1", "admin-1", "approved");
    expect(pushed()).toEqual(["eventFoxer"]);
  });
});

describe("applying to be an Event Coordinator", () => {
  const approvedClearance = [
    {
      status: "approved",
      roleType: "eventCoordinator",
      organizerApplication: {
        backgroundClearanceFile: { uploadedBy: "user-1", deletedAt: null },
      },
      providerFoxerApplication: null,
    },
  ];
  const approved = {
    id: "user-1",
    roleType: ["providerFoxer"],
    foxerSpecializations: [
      { roleType: "providerFoxer", category: "event_coordinators" },
    ],
    roleRequests: approvedClearance,
  };

  beforeEach(() => {
    findUserById.mockReset();
    findCoordinatorApproval.mockReset();
  });

  it("is refused for an approved Coordinator", async () => {
    findUserById.mockResolvedValue({
      id: "user-1",
      roleType: ["providerFoxer"],
    });
    findCoordinatorApproval.mockResolvedValue(approved);
    await expect(
      RoleRequestService.whyCannotApply("user-1", RoleApplicationType.eventCoordinator),
    ).resolves.toBe(ALREADY_A_COORDINATOR);
  });

  it("is open to a previously approved Coordinator who dropped the specialty", async () => {
    findUserById.mockResolvedValue({
      id: "user-1",
      roleType: ["providerFoxer"],
    });
    findCoordinatorApproval.mockResolvedValue({
      id: "user-1",
      roleType: ["providerFoxer"],
      foxerSpecializations: [],
      roleRequests: approvedClearance,
    });
    await expect(
      RoleRequestService.whyCannotApply("user-1", RoleApplicationType.eventCoordinator),
    ).resolves.toBeNull();
  });

  it("is open to a Provider without an approved clearance", async () => {
    findUserById.mockResolvedValue({
      id: "user-1",
      roleType: ["providerFoxer"],
    });
    findCoordinatorApproval.mockResolvedValue({
      id: "user-1",
      roleType: ["providerFoxer"],
      foxerSpecializations: [
        { roleType: "providerFoxer", category: "event_coordinators" },
      ],
      roleRequests: [],
    });
    await expect(
      RoleRequestService.whyCannotApply("user-1", RoleApplicationType.eventCoordinator),
    ).resolves.toBeNull();
  });

  it("is open to a legacy organizer holder without an approved clearance", async () => {
    findUserById.mockResolvedValue({
      id: "user-1",
      roleType: ["providerFoxer"],
    });
    findCoordinatorApproval.mockResolvedValue({
      id: "user-1",
      roleType: ["providerFoxer"],
      foxerSpecializations: [
        { roleType: "providerFoxer", category: "event_coordinators" },
      ],
      roleRequests: [],
    });
    await expect(
      RoleRequestService.whyCannotApply("user-1", RoleApplicationType.eventCoordinator),
    ).resolves.toBeNull();
  });

  it("still sends a non-Provider to the Provider application", async () => {
    findUserById.mockResolvedValue({ id: "user-1", roleType: [] });
    await expect(
      RoleRequestService.whyCannotApply("user-1", RoleApplicationType.eventCoordinator),
    ).resolves.toBe(COORDINATOR_IS_A_SPECIALTY);
  });

  it("still refuses a role already held, for other roles", async () => {
    findUserById.mockResolvedValue({ id: "user-1", roleType: ["eventFoxer"] });
    await expect(
      RoleRequestService.whyCannotApply("user-1", RoleType.eventFoxer),
    ).resolves.toMatch(/already have the Event Foxer role/);
  });
});
