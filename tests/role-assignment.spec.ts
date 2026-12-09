import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Role assignment is the only write that hands out capability directly, so the
 * rules around it are the point rather than the mechanics. Each of these covers
 * a specific way it goes wrong: an admin quietly promoting themselves, the last
 * administrator being demoted and locking everyone out, an invalid role reaching
 * an enum that has never heard of it, and a privilege change leaving no trace.
 */

const db = vi.hoisted(() => ({
  users: [] as {
    id: string;
    email: string;
    systemRole: string;
    roleType: string[];
  }[],
  audits: [] as Record<string, unknown>[],
  revoked: [] as string[],
  // Provider specialties, for the Event Coordinator check (api#527).
  specialties: [] as { userId: string; roleType: string; category: string }[],
}));

vi.mock("../src/utils/prisma", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          db.users.find((u) => u.id === where.id) ?? null,
      ),
      count: vi.fn(
        async ({ where }: { where: { systemRole: string } }) =>
          db.users.filter((u) => u.systemRole === where.systemRole).length,
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string };
          data: Record<string, unknown>;
        }) => {
          const u = db.users.find((x) => x.id === where.id)!;
          Object.assign(u, data);
          return u;
        },
      ),
    },
    foxerSpecialization: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { userId: string; roleType: string; category: string };
        }) =>
          db.specialties.filter(
            (x) =>
              x.userId === where.userId &&
              x.roleType === where.roleType &&
              x.category === where.category,
          ),
      ),
    },
    auditLog: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        db.audits.push(data);
        return data;
      }),
    },
  },
}));

vi.mock("../src/modules/auth/sessions.service", () => ({
  revokeAllSessions: vi.fn(async (id: string) => {
    db.revoked.push(id);
    return 2;
  }),
}));

// Losing a role ends the teams that depended on it (ADR 0005); what that
// does to appointments has its own tests.
const appointments = vi.hoisted(() => ({
  endForRevokedOrganizer: vi.fn(async () => undefined),
  endForRevokedOwner: vi.fn(async () => undefined),
}));
vi.mock("../src/modules/appointment/appointment.service", () => ({
  default: appointments,
}));

import RoleAssignmentSvc, {
  RoleAssignmentError,
} from "../src/modules/admin/role-assignment.service";

const admin = { userId: "admin-1", email: "admin@example.com" };

beforeEach(() => {
  db.users = [
    {
      id: "admin-1",
      email: "admin@example.com",
      systemRole: "admin",
      roleType: [],
    },
    {
      id: "admin-2",
      email: "admin2@example.com",
      systemRole: "admin",
      roleType: [],
    },
    {
      id: "user-1",
      email: "user@example.com",
      systemRole: "user",
      roleType: [],
    },
  ];
  db.audits = [];
  db.revoked = [];
  db.specialties = [];
  appointments.endForRevokedOrganizer.mockClear();
});

const lastAudit = () => db.audits[db.audits.length - 1];

describe("changing a system role", () => {
  it("promotes, revokes the target's sessions, and records it", async () => {
    const r = await RoleAssignmentSvc.changeSystemRole(
      admin,
      "user-1",
      "admin_secretary",
    );

    expect(r.target.systemRole).toBe("admin_secretary");
    expect(r.previous).toBe("user");
    // Authorization comes from the token's claims, so without this the new role
    // does not take effect until the old access token expires.
    expect(db.revoked).toContain("user-1");
    expect(lastAudit()).toMatchObject({
      action: "systemRole.change",
      outcome: "allowed",
      actorId: "admin-1",
      targetId: "user-1",
    });
  });

  it("refuses to let an admin change their own role, and records the attempt", async () => {
    await expect(
      RoleAssignmentSvc.changeSystemRole(admin, "admin-1", "user"),
    ).rejects.toThrow(RoleAssignmentError);

    expect(lastAudit()).toMatchObject({ outcome: "refused" });
    expect(lastAudit().metadata).toMatchObject({ reason: "self_change" });
    expect(db.users.find((u) => u.id === "admin-1")!.systemRole).toBe("admin");
  });

  it("refuses to demote the last administrator", async () => {
    db.users = db.users.filter((u) => u.id !== "admin-2");

    await expect(
      RoleAssignmentSvc.changeSystemRole(
        { userId: "someone-else", email: "other@example.com" },
        "admin-1",
        "user",
      ),
    ).rejects.toThrow(/only administrator/i);

    expect(lastAudit().metadata).toMatchObject({ reason: "last_admin" });
  });

  it("demotes an admin while another remains", async () => {
    const r = await RoleAssignmentSvc.changeSystemRole(
      admin,
      "admin-2",
      "user",
    );
    expect(r.target.systemRole).toBe("user");
  });

  it("rejects a role the schema has never heard of", async () => {
    await expect(
      RoleAssignmentSvc.changeSystemRole(admin, "user-1", "super_admin"),
    ).rejects.toThrow(/not a system role/i);
    expect(lastAudit().metadata).toMatchObject({ reason: "unknown_role" });
  });

  it("is a no-op when the role already matches", async () => {
    const r = await RoleAssignmentSvc.changeSystemRole(
      admin,
      "admin-2",
      "admin",
    );
    expect(r.changed).toBe(false);
    expect(db.revoked).toHaveLength(0);
  });
});

// api#608: an admin override records why, when the admin says; optional so
// the current admin screen keeps working (app#476 makes it required there).
describe("the admin's reason for a role change", () => {
  it("records a given reason, trimmed, on a role type change", async () => {
    await RoleAssignmentSvc.changeRoleTypes(
      admin,
      "user-1",
      ["eventFoxer"],
      "  Approved offline after an ID check  ",
    );
    expect(lastAudit()).toMatchObject({ outcome: "allowed" });
    expect(lastAudit().metadata).toMatchObject({
      adminReason: "Approved offline after an ID check",
    });
  });

  it("records a given reason on a system role change", async () => {
    await RoleAssignmentSvc.changeSystemRole(
      admin,
      "user-1",
      "admin_secretary",
      "Joins the review team",
    );
    expect(lastAudit().metadata).toMatchObject({
      adminReason: "Joins the review team",
    });
  });

  it.each([[undefined], [""], ["   "]])(
    "leaves the reason out of the audit when there is none (%j), never an empty string",
    async (reason) => {
      await RoleAssignmentSvc.changeRoleTypes(
        admin,
        "user-1",
        ["eventFoxer"],
        reason,
      );
      expect(lastAudit()).toMatchObject({ outcome: "allowed" });
      expect(lastAudit().metadata).not.toHaveProperty("adminReason");
    },
  );

  it("still applies every prerequisite and incompatibility check to an override", async () => {
    await expect(
      RoleAssignmentSvc.changeRoleTypes(
        admin,
        "user-1",
        ["investor"],
        "Trusted partner",
      ),
    ).rejects.toThrow(RoleAssignmentError);
    expect(lastAudit()).toMatchObject({ outcome: "refused" });
    expect(db.users.find((u) => u.id === "user-1")!.roleType).toEqual([]);
  });
});

describe("changing role types", () => {
  it("sets them, de-duplicates, revokes sessions and records it", async () => {
    const r = await RoleAssignmentSvc.changeRoleTypes(admin, "user-1", [
      "venueFoxer",
      "venueFoxer",
      "eventFoxer",
    ]);

    expect(r.target.roleType).toEqual(["venueFoxer", "eventFoxer"]);
    expect(db.revoked).toContain("user-1");
    expect(lastAudit()).toMatchObject({
      action: "roleType.change",
      outcome: "allowed",
    });
  });

  it("refuses self-assignment — granting yourself template:manage is escalation", async () => {
    await expect(
      RoleAssignmentSvc.changeRoleTypes(admin, "admin-1", ["eventFoxer"]),
    ).rejects.toThrow(/your own roles/i);
    expect(lastAudit().metadata).toMatchObject({ reason: "self_change" });
  });

  it("rejects an unknown role type", async () => {
    await expect(
      RoleAssignmentSvc.changeRoleTypes(admin, "user-1", [
        "venueFoxer",
        "wizard",
      ]),
    ).rejects.toThrow(/not a role type/i);
    expect(lastAudit().metadata).toMatchObject({ reason: "unknown_role_type" });
  });

  // api#537: an Investor is a Provider, and can't also own Venues or Events.
  describe("partner role rules", () => {
    it("refuses Investor without Provider, and records it", async () => {
      await expect(
        RoleAssignmentSvc.changeRoleTypes(admin, "user-1", ["investor"]),
      ).rejects.toMatchObject({ reason: "investor_needs_provider" });
      expect(lastAudit()).toMatchObject({ outcome: "refused" });
    });

    it("refuses taking Provider away from an Investor", async () => {
      db.users.find((u) => u.id === "user-1")!.roleType = [
        "providerFoxer",
        "investor",
      ];
      await expect(
        RoleAssignmentSvc.changeRoleTypes(admin, "user-1", ["investor"]),
      ).rejects.toMatchObject({ reason: "investor_needs_provider" });
    });

    it("refuses a new mix of Investor and Venue Foxer", async () => {
      db.users.find((u) => u.id === "user-1")!.roleType = [
        "providerFoxer",
        "investor",
      ];
      await expect(
        RoleAssignmentSvc.changeRoleTypes(admin, "user-1", [
          "providerFoxer",
          "investor",
          "venueFoxer",
        ]),
      ).rejects.toMatchObject({ reason: "investor_exclusive" });
    });

    it("refuses keeping a mix the account already held (api#628)", async () => {
      db.users.find((u) => u.id === "user-1")!.roleType = [
        "providerFoxer",
        "investor",
        "venueFoxer",
      ];
      await expect(
        RoleAssignmentSvc.changeRoleTypes(admin, "user-1", [
          "providerFoxer",
          "investor",
          "venueFoxer",
          "eventFoxer",
        ]),
      ).rejects.toMatchObject({ reason: "investor_exclusive" });
    });

    it("lets a mixed account be settled by removing Investor", async () => {
      db.users.find((u) => u.id === "user-1")!.roleType = [
        "providerFoxer",
        "investor",
        "venueFoxer",
      ];
      const r = await RoleAssignmentSvc.changeRoleTypes(admin, "user-1", [
        "providerFoxer",
        "venueFoxer",
      ]);
      expect(r.target.roleType).not.toContain("investor");
    });
  });

  // api#463: Event Coordinator comes from an approved application only.
  describe("Event Coordinator (organizer)", () => {
    it("can't be newly assigned by an admin, and the refusal is recorded", async () => {
      await expect(
        RoleAssignmentSvc.changeRoleTypes(admin, "user-1", [
          "providerFoxer",
          "organizer",
        ]),
      ).rejects.toMatchObject({
        status: 400,
        reason: "not_admin_assignable",
      });
      expect(lastAudit()).toMatchObject({ outcome: "refused" });
      expect(db.users.find((u) => u.id === "user-1")!.roleType).toEqual([]);
    });

    it("stays with someone who already holds it when other roles change", async () => {
      db.users.find((u) => u.id === "user-1")!.roleType = ["organizer"];

      const r = await RoleAssignmentSvc.changeRoleTypes(admin, "user-1", [
        "organizer",
        "venueFoxer",
      ]);

      expect(r.target.roleType).toEqual(["organizer", "venueFoxer"]);
    });

    it("can still be removed", async () => {
      db.users.find((u) => u.id === "user-1")!.roleType = [
        "organizer",
        "providerFoxer",
      ];

      const r = await RoleAssignmentSvc.changeRoleTypes(admin, "user-1", [
        "providerFoxer",
      ]);

      expect(r.target.roleType).toEqual(["providerFoxer"]);
      expect(appointments.endForRevokedOrganizer).toHaveBeenCalledWith(
        "user-1",
        "admin-1",
      );
    });

    // api#527: a Coordinator is a Provider with the event_coordinators
    // specialty; the legacy role decides nothing.
    it("leaves a Provider with the specialty a Coordinator when only the legacy role goes", async () => {
      db.users.find((u) => u.id === "user-1")!.roleType = [
        "organizer",
        "providerFoxer",
      ];
      db.specialties = [
        {
          userId: "user-1",
          roleType: "providerFoxer",
          category: "event_coordinators",
        },
      ];

      const r = await RoleAssignmentSvc.changeRoleTypes(admin, "user-1", [
        "providerFoxer",
      ]);

      expect(r.target.roleType).toEqual(["providerFoxer"]);
      expect(appointments.endForRevokedOrganizer).not.toHaveBeenCalled();
    });

    it("ends a Coordinator's Appointments when Provider goes", async () => {
      db.users.find((u) => u.id === "user-1")!.roleType = [
        "organizer",
        "providerFoxer",
      ];
      db.specialties = [
        {
          userId: "user-1",
          roleType: "providerFoxer",
          category: "event_coordinators",
        },
      ];

      await RoleAssignmentSvc.changeRoleTypes(admin, "user-1", ["organizer"]);

      expect(appointments.endForRevokedOrganizer).toHaveBeenCalledWith(
        "user-1",
        "admin-1",
      );
    });
  });
});
