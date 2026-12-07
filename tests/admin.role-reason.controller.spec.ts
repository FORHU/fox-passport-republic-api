import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * api#608: the admin role-change endpoints accept an optional `reason`,
 * trimmed and at most 500 characters, passed on to the audit entry.
 * Requests without it keep working (the current admin screen sends none).
 */

const svc = vi.hoisted(() => ({
  changeRoleTypes: vi.fn(async () => ({ target: { id: "u1" }, previous: [] })),
  changeSystemRole: vi.fn(async () => ({
    target: { id: "u1" },
    previous: "user",
    changed: true,
  })),
}));
vi.mock("../src/modules/admin/role-assignment.service", () => ({
  default: svc,
  RoleAssignmentError: class extends Error {},
}));

import AdminCtrl from "../src/modules/admin/admin.controller";

function response() {
  return {
    statusCode: 0,
    payload: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(p: unknown) {
      this.payload = p;
      return this;
    },
  };
}

const req = (body: object) =>
  ({
    body,
    params: { id: "u1" },
    user: { userId: "admin-1", email: "admin@example.com" },
  }) as never;

beforeEach(() => vi.clearAllMocks());

describe("the reason on an admin role change", () => {
  it("works without one", async () => {
    const res = response();
    await AdminCtrl.changeRoleTypes(
      req({ roleType: ["eventFoxer"] }),
      res as never,
    );
    expect(res.statusCode).toBe(200);
    expect(svc.changeRoleTypes).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      ["eventFoxer"],
      undefined,
    );
  });

  it("passes a given reason on, trimmed", async () => {
    const res = response();
    await AdminCtrl.changeRoleTypes(
      req({ roleType: ["eventFoxer"], reason: "  ID checked in person  " }),
      res as never,
    );
    expect(res.statusCode).toBe(200);
    expect(svc.changeRoleTypes).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      ["eventFoxer"],
      "ID checked in person",
    );
  });

  it("refuses a reason over 500 characters", async () => {
    const res = response();
    await AdminCtrl.changeRoleTypes(
      req({ roleType: ["eventFoxer"], reason: "x".repeat(501) }),
      res as never,
    );
    expect(res.statusCode).toBe(400);
    expect(svc.changeRoleTypes).not.toHaveBeenCalled();
  });

  it("takes a reason on a system role change too", async () => {
    const res = response();
    await AdminCtrl.changeSystemRole(
      req({ systemRole: "admin_secretary", reason: "Review team" }),
      res as never,
    );
    expect(res.statusCode).toBe(200);
    expect(svc.changeSystemRole).toHaveBeenCalledWith(
      expect.anything(),
      "u1",
      "admin_secretary",
      "Review team",
    );
  });
});
