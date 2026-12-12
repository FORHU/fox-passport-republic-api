import { describe, expect, it } from "vitest";
import {
  readPrivateBucketEnv,
  requirePrivateBucket,
} from "../src/utils/private-bucket-env";

describe("readPrivateBucketEnv", () => {
  it("accepts a dedicated bucket in production", () => {
    expect(
      readPrivateBucketEnv(" private-documents ", "public-media", {
        isDev: false,
      }),
    ).toBe("private-documents");
  });

  it("refuses production startup without a private bucket", () => {
    expect(() =>
      readPrivateBucketEnv(undefined, "public-media", { isDev: false }),
    ).toThrow(/AWS_S3_PRIVATE_BUCKET is not set.*Refusing to start/);
    expect(() =>
      readPrivateBucketEnv("  ", "public-media", { isDev: false }),
    ).toThrow(/AWS_S3_PRIVATE_BUCKET is not set/);
  });

  it("refuses the public media bucket as the private bucket in production", () => {
    expect(() =>
      readPrivateBucketEnv("public-media", " public-media ", {
        isDev: false,
      }),
    ).toThrow(/must be separate from AWS_S3_BUCKET/);
  });

  it("refuses the public media bucket in development too", () => {
    expect(() =>
      readPrivateBucketEnv("public-media", "public-media", { isDev: true }),
    ).toThrow(/must be separate from AWS_S3_BUCKET/);
  });

  it("allows non-production startup for unrelated features when unset", () => {
    expect(
      readPrivateBucketEnv(undefined, "public-media", { isDev: true }),
    ).toBe("");
  });

  it("starts in production mode without the bucket only when explicitly allowed (api#737)", () => {
    expect(
      readPrivateBucketEnv(undefined, "public-media", {
        isDev: false,
        allowMissing: true,
      }),
    ).toBe("");
    expect(() =>
      readPrivateBucketEnv(undefined, "public-media", {
        isDev: false,
        allowMissing: false,
      }),
    ).toThrow(/Refusing to start/);
    expect(() =>
      readPrivateBucketEnv("public-media", "public-media", {
        isDev: false,
        allowMissing: true,
      }),
    ).toThrow(/must be separate from AWS_S3_BUCKET/);
  });

  it("fails private document operations closed without a dedicated bucket", () => {
    expect(() => requirePrivateBucket(undefined)).toThrow(
      /AWS_S3_PRIVATE_BUCKET is not set.*Refusing to handle confidential documents/,
    );
    expect(requirePrivateBucket(" private-documents ")).toBe(
      "private-documents",
    );
  });
});
