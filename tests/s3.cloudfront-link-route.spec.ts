import { describe, expect, it } from "vitest";
import request from "supertest";
import app from "../src/app";

describe("open S3 download-link route", () => {
  it("does not expose a route that signs arbitrary object keys", async () => {
    const response = await request(app).get(
      "/api/v1/s3/get-cloudfront-url?key=users%2Fanother-user%2Fprivate%2Fid.pdf",
    );

    expect(response.status).toBe(404);
  });
});
