import { describe, it, expect, vi, beforeEach } from "vitest";

const notify = vi.fn();
const findRequestById = vi.fn();
const updateRequestStatus = vi.fn();

vi.mock("../src/utils/prisma", () => ({
  prisma: {
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        user: { update: vi.fn() },
        foxerSpecialization: { createMany: vi.fn() },
      }),
  },
}));
vi.mock("../src/modules/users/users.repository", () => ({ default: {} }));
vi.mock("../src/modules/role-request/role-request.repository", () => ({
  default: {
    findRequestById: (...a: unknown[]) => findRequestById(...a),
    updateRequestStatus: (...a: unknown[]) => updateRequestStatus(...a),
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: (...a: unknown[]) => notify(...a) },
}));
vi.mock("../src/modules/audit/audit.service", () => ({
  recordAudit: vi.fn(),
  recordChangeBy: vi.fn(),
}));

import RoleRequestService, {
  retiredRoleError,
} from "../src/modules/role-request/role-request.service";
import { roleLabel } from "../src/utils/role-labels";

/** api#897: people see role names, not codes. */
describe("role display names (api#897)", () => {
  it("names every role, retired ones too, and passes unknown codes through", () => {
    expect(roleLabel("eventFoxer")).toBe("Event Foxer");
    expect(roleLabel("venueFoxer")).toBe("Venue Foxer");
    expect(roleLabel("providerFoxer")).toBe("Provider Foxer");
    expect(roleLabel("organizer")).toBe("Event Coordinator");
    expect(roleLabel("investor")).toBe("Partner");
    expect(roleLabel("gearFoxer")).toBe("Gear Foxer");
    expect(roleLabel("somethingNew")).toBe("somethingNew");
  });

  it("points a retired role to Provider Foxer by name", () => {
    expect(retiredRoleError("gearFoxer")).toBe(
      "New Gear Foxer applications are closed. Apply for Provider Foxer instead.",
    );
  });

  describe("the applicant's notification", () => {
    beforeEach(() => {
      notify.mockReset();
      findRequestById.mockReset().mockResolvedValue({
        id: "req-1",
        userId: "user-1",
        roleType: "eventFoxer",
        status: "pending",
        user: { roleType: ["venueFoxer"] },
        eventFoxerApplication: null,
      });
      updateRequestStatus
        .mockReset()
        .mockImplementation(async (_id: string, status: string) => ({
          id: "req-1",
          userId: "user-1",
          roleType: "eventFoxer",
          status,
        }));
    });

    it("says the role's name when approved, and keeps the code in metadata", async () => {
      await RoleRequestService.reviewApplication(
        "req-1",
        "admin-1",
        "approved",
      );
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          message: "Your Event Foxer application has been approved!",
          metadata: expect.objectContaining({ roleType: "eventFoxer" }),
        }),
      );
    });

    it("says the role's name when rejected", async () => {
      await RoleRequestService.reviewApplication(
        "req-1",
        "admin-1",
        "rejected",
        "Your portfolio links did not open.",
      );
      const [{ message }] = notify.mock.calls[0];
      expect(message).toBe(
        "Your Event Foxer application was rejected. Reason: Your portfolio links did not open.",
      );
      expect(message).not.toContain("eventFoxer");
    });
  });
});
