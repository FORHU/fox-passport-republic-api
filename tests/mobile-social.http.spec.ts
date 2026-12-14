import { describe, it, expect, afterAll } from "vitest";
import crypto from "crypto";
import request from "supertest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { auth } from "../src/infrastructure/auth/better-auth";

/** Google and Facebook sign-in for the mobile app, in the browser (api#766). */
describe("mobile browser social sign-in", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const email = `social_${run}@test.com`;
  const password = "Passw0rd!x1-long-enough";
  const sha = (s: string) =>
    crypto.createHash("sha256").update(s).digest("hex");
  const codes: string[] = [];

  afterAll(async () => {
    await prisma.verification.deleteMany({
      where: {
        identifier: { in: codes.map((c) => `mobile-social:${sha(c)}`) },
      },
    });
    await prisma.user.deleteMany({ where: { email } });
  });

  /** A real session, as Better Auth makes one. */
  const sessionToken = async () => {
    await prisma.user.deleteMany({ where: { email } });
    await auth.api.signUpEmail({
      body: { email, password, name: "Social Test", username: `social${run}` },
    });
    await prisma.user.update({
      where: { email },
      data: { isEmailVerified: true },
    });
    const out = await auth.api.signInEmail({ body: { email, password } });
    return out.token as string;
  };
  const issue = async (token: string, ttlMs = 60_000) => {
    const code = crypto.randomBytes(16).toString("base64url");
    codes.push(code);
    await prisma.verification.create({
      data: {
        identifier: `mobile-social:${sha(code)}`,
        value: token,
        expiresAt: new Date(Date.now() + ttlMs),
      },
    });
    return code;
  };
  const exchange = (code: unknown) =>
    request(app).post("/api/v1/auth/mobile-social/exchange").send({ code });

  it("an unknown provider is not found", async () => {
    const res = await request(app).get(
      "/api/v1/auth/mobile-social/start/myspace",
    );
    expect(res.status).toBe(404);
  });

  it("a provider that is not set up sends the browser back to the app with an error", async () => {
    const res = await request(app).get(
      "/api/v1/auth/mobile-social/start/google",
    );
    // Without Google credentials Better Auth has no such provider; with them
    // it goes to Google. Either way the browser never sees a bare error page.
    expect([302]).toContain(res.status);
    expect(res.headers.location).toMatch(
      /^(foxpassport:\/\/app\/auth\/google\/callback\?error=|https:\/\/accounts\.google\.com)/,
    );
  });

  it("sends a refused sign-in back to the app, and only to an allowed app", async () => {
    const res = await request(app).get(
      "/api/v1/auth/mobile-social/complete?p=facebook&error=access_denied&r=https%3A%2F%2Fevil.example",
    );
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(
      "foxpassport://app/auth/facebook/callback?error=access_denied",
    );
  });

  it("sends the browser back to the Flutter web app's auth page on localhost, but not to other sites", async () => {
    const web = await request(app).get(
      "/api/v1/auth/mobile-social/complete?p=google&error=access_denied&r=http%3A%2F%2Flocalhost%3A5000",
    );
    expect(web.headers.location).toBe(
      "http://localhost:5000/auth.html?error=access_denied",
    );
    const other = await request(app).get(
      "/api/v1/auth/mobile-social/complete?p=google&error=access_denied&r=http%3A%2F%2Fevil.example%3A5000",
    );
    expect(other.headers.location).toBe(
      "foxpassport://app/auth/google/callback?error=access_denied",
    );
  });

  it("with no session, sends the browser back with an error and no code", async () => {
    const res = await request(app).get(
      "/api/v1/auth/mobile-social/complete?p=google",
    );
    expect(res.headers.location).toBe(
      "foxpassport://app/auth/google/callback?error=no_session",
    );
  });

  it("swaps a code for the session, once", async () => {
    const token = await sessionToken();
    const code = await issue(token);
    const first = await exchange(code);
    expect(first.status).toBe(200);
    expect(first.body.token).toBe(token);
    expect(first.body.user.email).toBe(email);
    expect((await exchange(code)).status).toBe(400);
  });

  it("refuses an expired, unknown or malformed code", async () => {
    const token = await sessionToken();
    expect((await exchange(await issue(token, -1000))).status).toBe(400);
    expect((await exchange("nope")).status).toBe(400);
    expect((await exchange(undefined)).status).toBe(400);
    expect((await exchange("x".repeat(200))).status).toBe(400);
  });
});
