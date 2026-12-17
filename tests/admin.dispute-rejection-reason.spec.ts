import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { signTestSession } from "./helpers/test-session";

const adminService = vi.hoisted(() => ({
  resolveDispute: vi.fn(async () => ({ id: "refund-1", status: "succeeded" })),
}));
vi.mock("../src/modules/admin/admin.service", () => ({
  default: adminService,
}));

const { default: app } = await import("../src/app");
const endpoint = "/api/v1/admin/disputes/refund-1/resolve";

function bearer(systemRole: "user" | "admin") {
  return `Bearer ${signTestSession({
    userId: `dispute-${systemRole}`,
    email: `${systemRole}@test.local`,
    systemRole,
    roleType: [],
  })}`;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("PATCH /admin/disputes/:id/resolve", () => {
  it("requires and passes the applicant-facing reason on rejection", async () => {
    const response = await request(app)
      .patch(endpoint)
      .set("Authorization", bearer("admin"))
      .send({
        action: "reject",
        reason: "The original payment was already refunded.",
      });

    expect(response.status).toBe(200);
    expect(adminService.resolveDispute).toHaveBeenCalledWith(
      "refund-1",
      "reject",
      { userId: "dispute-admin", email: "admin@test.local" },
      "The original payment was already refunded.",
    );
  });

  it("rejects missing, short, and overlong reasons before resolving", async () => {
    for (const body of [
      { action: "reject" },
      { action: "reject", reason: "too short" },
      { action: "reject", reason: "x".repeat(1001) },
    ]) {
      const response = await request(app)
        .patch(endpoint)
        .set("Authorization", bearer("admin"))
        .send(body);
      expect(response.status).toBe(400);
    }
    expect(adminService.resolveDispute).not.toHaveBeenCalled();
  });

  it("keeps approval available without a rejection reason", async () => {
    const response = await request(app)
      .patch(endpoint)
      .set("Authorization", bearer("admin"))
      .send({ action: "approve" });

    expect(response.status).toBe(200);
    expect(adminService.resolveDispute).toHaveBeenCalledWith(
      "refund-1",
      "approve",
      { userId: "dispute-admin", email: "admin@test.local" },
      undefined,
    );
  });

  it("preserves the disputes:resolve permission guard", async () => {
    const response = await request(app)
      .patch(endpoint)
      .set("Authorization", bearer("user"))
      .send({ action: "reject", reason: "This is a valid test reason." });

    expect(response.status).toBe(403);
    expect(adminService.resolveDispute).not.toHaveBeenCalled();
  });
});
