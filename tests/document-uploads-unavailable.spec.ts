import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * api#774: with no private storage configured, every route that takes an
 * identity or supporting document answers 503 with a plain message before
 * reading or storing anything. Nothing names a setting or a bucket.
 */

const { config, uploadPrivateFile, createPrivateFile, createRequest } =
  vi.hoisted(() => ({
    config: { AWS_S3_PRIVATE_BUCKET: "" },
    uploadPrivateFile: vi.fn(),
    createPrivateFile: vi.fn(),
    createRequest: vi.fn(),
  }));

vi.mock("../src/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config")>();
  return {
    ...actual,
    get AWS_S3_PRIVATE_BUCKET() {
      return config.AWS_S3_PRIVATE_BUCKET;
    },
  };
});
vi.mock("../src/modules/s3/s3.service", () => ({
  default: { uploadPrivateFile: (...a: unknown[]) => uploadPrivateFile(...a) },
}));
vi.mock("../src/modules/file/file.repository", () => ({
  default: { createPrivateFile: (...a: unknown[]) => createPrivateFile(...a) },
}));
vi.mock("../src/modules/role-request/role-request.service", () => ({
  default: { createRequest: (...a: unknown[]) => createRequest(...a) },
  retiredRoleError: vi.fn(),
}));
vi.mock(
  "../src/modules/identity-verification/identity-verification.service",
  () => ({ default: { submit: vi.fn() } }),
);

const { default: FileSvc } = await import("../src/modules/file/file.service");
const { default: FileCtrl } =
  await import("../src/modules/file/file.controller");
const { default: RoleRequestCtrl } =
  await import("../src/modules/role-request/role-request.controller");
const { default: IdentityVerificationCtrl } =
  await import("../src/modules/identity-verification/identity-verification.controller");

const MESSAGE =
  "Document uploads are temporarily unavailable. Please try again later.";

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

const pdf = {
  buffer: Buffer.from("%PDF-1.4"),
  originalname: "id.pdf",
  mimetype: "application/pdf",
  size: 8,
};

const expectUnavailable = (r: ReturnType<typeof res>) => {
  expect(r.statusCode).toBe(503);
  expect(r.body).toEqual({
    success: false,
    message: MESSAGE,
    code: "DOCUMENT_UPLOADS_UNAVAILABLE",
  });
  expect(JSON.stringify(r.body)).not.toMatch(/AWS_|S3|bucket/i);
  expect(uploadPrivateFile).not.toHaveBeenCalled();
  expect(createPrivateFile).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  config.AWS_S3_PRIVATE_BUCKET = "";
});

describe("document uploads with no private storage configured", () => {
  it("refuses a private file upload with 503", async () => {
    const r = res();
    await FileCtrl.uploadPrivate(
      { user: { userId: "u1" }, file: pdf, body: {} } as never,
      r as never,
    );
    expectUnavailable(r);
  });

  it("refuses a Foxer application before reading or storing anything", async () => {
    const r = res();
    await RoleRequestCtrl.apply(
      {
        user: { userId: "u1" },
        body: { roleType: "providerFoxer", data: "{}" },
        files: { validId1File: [pdf] },
      } as never,
      r as never,
    );
    expectUnavailable(r);
    expect(createRequest).not.toHaveBeenCalled();
  });

  it("refuses an identity verification before storing anything", async () => {
    const r = res();
    await IdentityVerificationCtrl.submit(
      {
        user: { userId: "u1" },
        body: { idType: "passport" },
        files: { idFile: [pdf], selfieFile: [pdf] },
      } as never,
      r as never,
    );
    expectUnavailable(r);
  });

  it("logs the cause on the server only", async () => {
    const r = res();
    await FileCtrl.uploadPrivate(
      { user: { userId: "u1" }, file: pdf, body: {} } as never,
      r as never,
    );
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("private document storage is not configured"),
    );
  });

  it("the file service refuses too, with the same plain error", async () => {
    await expect(FileSvc.storePrivateDocument("u1", pdf)).rejects.toMatchObject(
      { status: 503, code: "DOCUMENT_UPLOADS_UNAVAILABLE", message: MESSAGE },
    );
    expect(uploadPrivateFile).not.toHaveBeenCalled();
  });

  it("still asks for sign-in first", async () => {
    const r = res();
    await FileCtrl.uploadPrivate({ file: pdf, body: {} } as never, r as never);
    expect(r.statusCode).toBe(401);
  });
});

describe("document uploads with private storage configured", () => {
  it("stores a private file as before", async () => {
    config.AWS_S3_PRIVATE_BUCKET = "private-bucket";
    uploadPrivateFile.mockResolvedValue({
      key: "users/u1/private/x.pdf",
      contentType: "application/pdf",
    });
    createPrivateFile.mockResolvedValue({ id: "f-1" });
    const r = res();
    await FileCtrl.uploadPrivate(
      { user: { userId: "u1" }, file: pdf, body: {} } as never,
      r as never,
    );
    expect(r.statusCode).toBe(201);
    expect(createPrivateFile).toHaveBeenCalledTimes(1);
  });
});
