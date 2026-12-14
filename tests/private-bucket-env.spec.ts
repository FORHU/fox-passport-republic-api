import { describe, expect, it } from "vitest";
import {
  readPrivateBucketEnv,
  requirePrivateBucket,
} from "../src/utils/private-bucket-env";

describe("readPrivateBucketEnv", () => {
  it("accepts a dedicated bucket in production", () => {
    expect(readPrivateBucketEnv(" private-documents ", { isDev: false })).toBe(
      "private-documents",
    );
  });

  it("refuses production startup without a private bucket", () => {
    expect(() => readPrivateBucketEnv(undefined, { isDev: false })).toThrow(
      /AWS_S3_PRIVATE_BUCKET is not set.*Refusing to start/,
    );
    expect(() => readPrivateBucketEnv("  ", { isDev: false })).toThrow(
      /AWS_S3_PRIVATE_BUCKET is not set/,
    );
  });

  it("accepts the media bucket's name (D10, api#737); s3.ts then checks the private prefix before any document", () => {
    expect(readPrivateBucketEnv(" public-media ", { isDev: false })).toBe(
      "public-media",
    );
    expect(readPrivateBucketEnv("public-media", { isDev: true })).toBe(
      "public-media",
    );
  });

  it("allows non-production startup for unrelated features when unset", () => {
    expect(readPrivateBucketEnv(undefined, { isDev: true })).toBe("");
  });

  it("starts in production mode without the bucket only when explicitly allowed (api#737)", () => {
    expect(
      readPrivateBucketEnv(undefined, { isDev: false, allowMissing: true }),
    ).toBe("");
    expect(() =>
      readPrivateBucketEnv(undefined, { isDev: false, allowMissing: false }),
    ).toThrow(/Refusing to start/);
  });

  it("fails private document operations closed without a bucket", () => {
    expect(() => requirePrivateBucket(undefined)).toThrow(
      /AWS_S3_PRIVATE_BUCKET is not set.*Refusing to handle confidential documents/,
    );
    expect(requirePrivateBucket(" private-documents ")).toBe(
      "private-documents",
    );
  });
});
