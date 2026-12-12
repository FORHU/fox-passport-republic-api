import { beforeEach, describe, expect, it, vi } from "vitest";

const { getPrivateObjectUrl } = vi.hoisted(() => ({
  getPrivateObjectUrl: vi.fn(),
}));

vi.mock("../src/utils/s3", () => ({ getPrivateObjectUrl }));

const { signPrivateFiles } = await import("../src/utils/private-files");

describe("signPrivateFiles audit trail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getPrivateObjectUrl.mockResolvedValue("https://private.test/signed-token");
  });

  it("issues a five-minute link and audits the file without logging its URL", async () => {
    const file = {
      id: "file-1",
      type: "application/pdf",
      isPrivate: true,
      storageKey: "users/applicant-1/private/proof.pdf",
      url: "",
    };
    const actor = { userId: "admin-1", email: "admin@example.test" };
    const recordAudit = vi.fn().mockResolvedValue(undefined);

    const result = await signPrivateFiles(
      { investorApplication: { proofOfFunds: file } },
      async (fileId, fileType) =>
        recordAudit({
          actorId: actor.userId,
          actorEmail: actor.email,
          action: "privateDocument.linkIssued",
          targetId: fileId,
          outcome: "allowed",
          metadata: {
            context: "role-request-review",
            fileType,
          },
        }),
    );

    expect(getPrivateObjectUrl).toHaveBeenCalledWith(
      "users/applicant-1/private/proof.pdf",
    );
    expect(recordAudit).toHaveBeenCalledWith({
      actorId: "admin-1",
      actorEmail: "admin@example.test",
      action: "privateDocument.linkIssued",
      targetId: "file-1",
      outcome: "allowed",
      metadata: {
        context: "role-request-review",
        fileType: "application/pdf",
      },
    });
    expect(JSON.stringify(recordAudit.mock.calls)).not.toContain(
      "private.test/signed-token",
    );
    expect(JSON.stringify(result)).toContain(
      "https://private.test/signed-token",
    );
    expect(JSON.stringify(result)).not.toContain("storageKey");
  });

  it("does not mint a link when an auditable file identifier is missing", async () => {
    const file = {
      type: "application/pdf",
      isPrivate: true,
      storageKey: "users/applicant-1/private/proof.pdf",
    };
    const recordAudit = vi.fn();

    await expect(
      signPrivateFiles({ proofOfFunds: file }, recordAudit),
    ).rejects.toThrow("Cannot issue a private document link without a file ID");

    expect(getPrivateObjectUrl).not.toHaveBeenCalled();
    expect(recordAudit).not.toHaveBeenCalled();
  });
});
