import { describe, expect, it } from "vitest";
import { readPrivateBucketEnv } from "../src/utils/private-bucket-env";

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

  it("preserves the existing non-production fallback when unset", () => {
    expect(
      readPrivateBucketEnv(undefined, "public-media", { isDev: true }),
    ).toBe("");
  });
});
