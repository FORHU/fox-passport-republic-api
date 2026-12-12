import { describe, expect, it } from "vitest";
import request from "supertest";
import app from "../src/app";
import { createTestToken } from "./setup";

const ordinaryUser = {
  userId: "private-doc-reader-1",
  email: "reader@example.test",
};
const auth = `Bearer ${createTestToken(
  ordinaryUser.userId,
  ordinaryUser.email,
  [],
  "user",
)}`;

describe("private document access boundaries", () => {
  it("requires a session and role permission to list role-request documents", async () => {
    const anonymous = await request(app).get("/api/v1/role-requests/list");
    expect(anonymous.status).toBe(401);

    const ordinary = await request(app)
      .get("/api/v1/role-requests/list")
      .set("Authorization", auth);
    expect(ordinary.status).toBe(403);
  });

  it("requires a session and user-management permission to list identity documents", async () => {
    const anonymous = await request(app).get("/api/v1/identity-verification");
    expect(anonymous.status).toBe(401);

    const ordinary = await request(app)
      .get("/api/v1/identity-verification")
      .set("Authorization", auth);
    expect(ordinary.status).toBe(403);
  });

  it("does not let a signed-in account mint a link for another account's key", async () => {
    const response = await request(app)
      .get(
        "/api/v1/s3/get-cloudfront-url?key=users%2Fanother-user%2Fprivate%2Fid.pdf",
      )
      .set("Authorization", auth);

    expect(response.status).toBe(404);
    expect(response.text).not.toContain("signed");
  });
});
