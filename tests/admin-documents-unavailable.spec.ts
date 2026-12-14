import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * api#773: with no private storage configured, the admin application lists
 * still load (documents that can't be linked are marked unavailable), and an
 * admin can't approve what they couldn't check. Rejecting still works.
 */

const { getPrivateObjectUrl, config } = vi.hoisted(() => ({
  getPrivateObjectUrl: vi.fn(),
  config: { AWS_S3_PRIVATE_BUCKET: "" },
}));

vi.mock("../src/utils/s3", () => ({ getPrivateObjectUrl }));
vi.mock("../src/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config")>();
  return {
    ...actual,
    get AWS_S3_PRIVATE_BUCKET() {
      return config.AWS_S3_PRIVATE_BUCKET;
    },
  };
});

const reviewApplication = vi.fn();
const reviewIdentity = vi.fn();
vi.mock("../src/modules/role-request/role-request.service", () => ({
  default: { reviewApplication: (...a: unknown[]) => reviewApplication(...a) },
  retiredRoleError: vi.fn(),
}));
vi.mock(
  "../src/modules/identity-verification/identity-verification.service",
  () => ({
    default: { review: (...a: unknown[]) => reviewIdentity(...a) },
  }),
);
vi.mock("../src/infrastructure/socket/invalidate", () => ({
  announceAdminQueueChanged: vi.fn(),
  announceToUser: vi.fn(),
  announceToAdmins: vi.fn(),
}));
vi.mock("../src/modules/audit/audit.service", () => ({
  recordAudit: vi.fn(),
}));

const { signPrivateFiles } = await import("../src/utils/private-files");
const { default: RoleRequestController } =
  await import("../src/modules/role-request/role-request.controller");
const { default: IdentityVerificationController } =
  await import("../src/modules/identity-verification/identity-verification.controller");

const res = () => {
  const r = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      r.statusCode = code;
      return r;
    },
    json(body: unknown) {
      r.body = body;
      return r;
    },
  };
  return r;
};

const roleReview = (status: string) =>
  ({
    user: { userId: "admin-1" },
    params: { id: "req-1" },
    body: {
      status,
      rejectionReason: "Blurry ID",
      flaggedDocuments: status === "revision_requested" ? ["validId1"] : [],
      revisionNote: "Please re-upload",
    },
  }) as never;

const identityReview = (decision: string) =>
  ({
    user: { userId: "admin-1" },
    params: { id: "iv-1" },
    body: { decision, reason: "Blurry ID" },
  }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  config.AWS_S3_PRIVATE_BUCKET = "";
  reviewApplication.mockResolvedValue({ id: "req-1", userId: "user-1" });
  reviewIdentity.mockResolvedValue({ userId: "user-1" });
});

describe("signPrivateFiles when a document can't be linked", () => {
  it("marks that document unavailable and still returns the list", async () => {
    getPrivateObjectUrl.mockImplementation(async (key: string) => {
      if (key.includes("broken")) throw new Error("bucket not configured");
      return "https://private.test/signed";
    });
    const audit = vi.fn().mockResolvedValue(undefined);
    const list = [
      {
        id: "req-1",
        validId: {
          id: "f-1",
          type: "image/png",
          isPrivate: true,
          storageKey: "users/u1/private/broken.png",
          url: "",
        },
        selfie: {
          id: "f-2",
          type: "image/png",
          isPrivate: true,
          storageKey: "users/u1/private/ok.png",
          url: "",
        },
        legacyPublic: {
          id: "f-3",
          isPrivate: false,
          url: "https://cdn.test/old.png",
        },
      },
    ];

    const out = await signPrivateFiles(list, audit);

    expect(out).toHaveLength(1);
    expect(out[0].validId).toEqual({
      id: "f-1",
      type: "image/png",
      isPrivate: true,
      url: "",
      unavailable: true,
    });
    expect(out[0].selfie.url).toBe("https://private.test/signed");
    expect(out[0].selfie).not.toHaveProperty("unavailable");
    expect(out[0].legacyPublic.url).toBe("https://cdn.test/old.png");
    // Only the link actually issued is audited.
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith("f-2", "image/png");
    // No storage key or configuration detail reaches the response.
    expect(JSON.stringify(out)).not.toMatch(
      /storageKey|private\/broken|bucket/,
    );
  });
});

describe("approving while documents can't be opened", () => {
  it("refuses a role application approval with DOCUMENTS_UNAVAILABLE", async () => {
    const r = res();
    await RoleRequestController.review(roleReview("approved"), r as never);
    expect(r.statusCode).toBe(409);
    expect(r.body).toMatchObject({
      success: false,
      code: "DOCUMENTS_UNAVAILABLE",
    });
    expect(JSON.stringify(r.body)).not.toMatch(/AWS_|S3|bucket/i);
    expect(reviewApplication).not.toHaveBeenCalled();
  });

  it.each(["rejected", "revision_requested"])(
    "still lets an admin mark a role application %s",
    async (status) => {
      const r = res();
      await RoleRequestController.review(roleReview(status), r as never);
      expect(r.statusCode).toBe(200);
      expect(reviewApplication).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses an identity verification approval", async () => {
    const r = res();
    await IdentityVerificationController.review(
      identityReview("approved"),
      r as never,
    );
    expect(r.statusCode).toBe(409);
    expect(r.body).toMatchObject({ code: "DOCUMENTS_UNAVAILABLE" });
    expect(reviewIdentity).not.toHaveBeenCalled();
  });

  it("still lets an admin reject an identity verification", async () => {
    const r = res();
    await IdentityVerificationController.review(
      identityReview("rejected"),
      r as never,
    );
    expect(r.statusCode).toBe(200);
    expect(reviewIdentity).toHaveBeenCalledTimes(1);
  });

  it("approves normally once private storage is configured", async () => {
    config.AWS_S3_PRIVATE_BUCKET = "private-bucket";
    const r1 = res();
    await RoleRequestController.review(roleReview("approved"), r1 as never);
    expect(r1.statusCode).toBe(200);
    expect(reviewApplication).toHaveBeenCalledTimes(1);
    const r2 = res();
    await IdentityVerificationController.review(
      identityReview("approved"),
      r2 as never,
    );
    expect(r2.statusCode).toBe(200);
    expect(reviewIdentity).toHaveBeenCalledTimes(1);
  });
});
