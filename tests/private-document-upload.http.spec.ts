import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/app";
import { signTestSession } from "./helpers/test-session";

describe("private document upload gate", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns 503 before storing an ID when infrastructure is unverified", async () => {
    vi.stubEnv("PRIVATE_DOCUMENTS_ACCESS_VERIFIED", "false");
    const response = await request(app)
      .post("/api/v1/files/upload-private")
      .set(
        "Authorization",
        `Bearer ${signTestSession({ userId: "private-doc-test-user" })}`,
      )
      .attach("file", Buffer.from("%PDF-1.4\nsynthetic test document"), {
        filename: "synthetic-id.pdf",
        contentType: "application/pdf",
      });

    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({
      code: "PRIVATE_DOCUMENTS_UNAVAILABLE",
    });
  });
});
