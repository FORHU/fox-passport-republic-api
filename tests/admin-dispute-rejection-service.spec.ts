import { beforeEach, describe, expect, it, vi } from "vitest";

const repository = vi.hoisted(() => ({
  resolveRefund: vi.fn(async (id: string, data: { reason: string }) => ({
    id,
    bookingId: "booking-1",
    status: "succeeded",
    reason: data.reason,
  })),
  findBookingOwner: vi.fn(async () => ({ userId: "citizen-1" })),
}));
vi.mock("../src/modules/admin/admin.repository", () => ({
  default: repository,
}));

const audit = vi.hoisted(() => ({ recordAudit: vi.fn(async () => {}) }));
vi.mock("../src/modules/audit/audit.service", () => audit);

const notifications = vi.hoisted(() => ({ create: vi.fn(async () => ({})) }));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: notifications,
}));

const { default: AdminService } =
  await import("../src/modules/admin/admin.service");

describe("AdminService.resolveDispute rejection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(AdminService, "announceRefundChanged").mockResolvedValue();
  });

  it("stores and audits the reason, then notifies only the booking Citizen", async () => {
    const actor = { userId: "admin-1", email: "admin@test.local" };
    const reason = "The original payment was already refunded.";

    await AdminService.resolveDispute("refund-1", "reject", actor, reason);

    expect(repository.resolveRefund).toHaveBeenCalledWith("refund-1", {
      resolvedBy: "admin-1",
      reason,
    });
    expect(audit.recordAudit).toHaveBeenCalledWith({
      actorId: "admin-1",
      actorEmail: "admin@test.local",
      action: "refund.dispute.reject",
      targetId: "refund-1",
      outcome: "allowed",
      metadata: { reason },
    });
    expect(repository.findBookingOwner).toHaveBeenCalledWith("booking-1");
    expect(notifications.create).toHaveBeenCalledWith({
      userId: "citizen-1",
      type: "refund_dispute_rejected",
      title: "Refund request rejected",
      message: `Your failed refund dispute was rejected. Reason: ${reason}`,
      metadata: { refundId: "refund-1", bookingId: "booking-1" },
    });
    expect(AdminService.announceRefundChanged).toHaveBeenCalledWith(
      "booking-1",
    );
  });

  it("refuses an invalid reason before changing the refund", async () => {
    await expect(
      AdminService.resolveDispute(
        "refund-1",
        "reject",
        {
          userId: "admin-1",
          email: "admin@test.local",
        },
        "too short",
      ),
    ).rejects.toMatchObject({
      status: 400,
      code: "REJECTION_REASON_REQUIRED",
    });

    expect(repository.resolveRefund).not.toHaveBeenCalled();
    expect(audit.recordAudit).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });
});
