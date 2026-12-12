import { describe, expect, it } from "vitest";
import request from "supertest";
import app from "../src/app";
import { PRIVATE_LINK_TTL_SECONDS } from "../src/utils/s3";

describe("open S3 download-link route", () => {
  it("uses the approved five-minute lifetime for private document links", () => {
    expect(PRIVATE_LINK_TTL_SECONDS).toBe(5 * 60);
  });

  it("does not expose a route that signs arbitrary object keys", async () => {
    const response = await request(app).get(
      "/api/v1/s3/get-cloudfront-url?key=users%2Fanother-user%2Fprivate%2Fid.pdf",
    );

    expect(response.status).toBe(404);
  });
});
