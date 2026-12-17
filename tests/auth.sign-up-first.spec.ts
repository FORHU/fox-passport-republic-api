import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import request from "supertest";

/**
 * api#817: sign-up confirms the email before the password. start mails a
 * code, verify-email trades it for a one-time token, complete creates the
 * account (email verified, no username, name parts kept) and signs in.
 *
 * Real Postgres and Redis, as auth.email-verification.spec.ts. Mail is mocked.
 */

const sendTemplatedEmail = vi.hoisted(() =>
  vi.fn(async (_args: unknown) => undefined),
);
vi.mock("../src/utils/helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/helpers")>()),
  sendTemplatedEmail,
}));

import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import redisUtil from "../src/utils/redis.util";
import { APIError } from "better-auth/api";
import { auth } from "../src/infrastructure/auth/better-auth";
import {
  SIGN_UP_ERRORS,
  SIGN_UP_OTP_ATTEMPTS,
} from "../src/infrastructure/auth/sign-up-first.plugin";

const PREFIX = "sign-up-first.test.";
const PASSWORD = "SuperSecurePassword123!";
const stamp = Date.now();
let n = 0;
const nextEmail = () => `${PREFIX}${stamp}.${++n}@example.com`;

type Mail = {
  template_name: string;
  email_data: { email: string; OTP_CODE: string };
};
const lastCode = (email: string) =>
  sendTemplatedEmail.mock.calls
    .map(([args]) => args as Mail)
    .filter(
      (m) =>
        m.template_name === "verification-email.html" &&
        m.email_data.email === email,
    )
    .at(-1)?.email_data.OTP_CODE;

const start = (email: string) =>
  request(app).post("/api/v1/auth/sign-up/start").send({ email });
const verify = (email: string, otp: string) =>
  request(app).post("/api/v1/auth/sign-up/verify-email").send({ email, otp });
const complete = (body: Record<string, unknown>) =>
  request(app)
    .post("/api/v1/auth/sign-up/complete")
    .send({
      firstName: "Juan",
      middleName: "Santos",
      lastName: "Cruz",
      password: PASSWORD,
      ...body,
    });

/**
 * complete through Better Auth's own API, past the HTTP sign-up limit (10 an
 * hour per IP). Without Redis, as in CI, that limit counts in memory and
 * can't be cleared, so the refusals are checked here and HTTP is kept for
 * the sign-ups that go through.
 */
async function completeDirect(body: Record<string, unknown>) {
  try {
    const res = await auth.api.signUpComplete({
      body: {
        firstName: "Juan",
        middleName: "Santos",
        lastName: "Cruz",
        password: PASSWORD,
        ...body,
      },
      asResponse: true,
    });
    return { status: res.status, body: await res.json() };
  } catch (e) {
    // A refusal from a before hook (the password policy) is thrown.
    if (e instanceof APIError) return { status: e.statusCode, body: e.body };
    throw e;
  }
}

/** start and verify-email for a new email: its token. */
async function tokenFor(email: string) {
  expect((await start(email)).status).toBe(200);
  const res = await verify(email, lastCode(email)!);
  expect(res.status).toBe(200);
  return res.body.token as string;
}

const wrongCode = (code: string) =>
  String((Number(code) + 1) % 1_000_000).padStart(6, "0");

async function cleanUp() {
  const where = { user: { email: { startsWith: PREFIX } } };
  await prisma.session.deleteMany({ where });
  await prisma.account.deleteMany({ where });
  await prisma.user.deleteMany({ where: { email: { startsWith: PREFIX } } });
  await prisma.verification.deleteMany({
    where: { identifier: { contains: PREFIX } },
  });
}

async function clearLimits() {
  const redis = redisUtil.getClient();
  if (!redis) return;
  for (const match of ["rl:register:*", "rl:otp-send:*", "rl:otp-verify:*"]) {
    for await (const keys of redis.scanIterator({ MATCH: match })) {
      const batch = Array.isArray(keys) ? keys : [keys];
      if (batch.length) await redis.del(batch);
    }
  }
}

beforeAll(async () => {
  await redisUtil.initialize().catch(() => {});
  await clearLimits();
  await cleanUp();
});

afterAll(cleanUp);

beforeEach(async () => {
  await clearLimits();
  sendTemplatedEmail.mockClear();
});

describe("sign-up/start", () => {
  it("mails a 6-digit code and creates no account", async () => {
    const email = nextEmail();
    const res = await start(email);
    expect(res.status).toBe(200);
    expect(lastCode(email)).toMatch(/^\d{6}$/);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  it("refuses an email that already has an account", async () => {
    const email = nextEmail();
    await complete({ email, token: await tokenFor(email) });
    sendTemplatedEmail.mockClear();
    const res = await start(email.toUpperCase());
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL");
    expect(sendTemplatedEmail).not.toHaveBeenCalled();
  });

  it("refuses something that isn't an email", async () => {
    const res = await start("not-an-email");
    expect(res.status).toBe(400);
  });
});

describe("sign-up/verify-email", () => {
  it("refuses a wrong code and still takes the right one", async () => {
    const email = nextEmail();
    await start(email);
    const code = lastCode(email)!;
    const wrong = await verify(email, wrongCode(code));
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toBe(SIGN_UP_ERRORS.INVALID_OTP);
    const right = await verify(email, code);
    expect(right.status).toBe(200);
    expect(typeof right.body.token).toBe("string");
  });

  it("takes a code once", async () => {
    const email = nextEmail();
    await start(email);
    const code = lastCode(email)!;
    expect((await verify(email, code)).status).toBe(200);
    expect((await verify(email, code)).status).toBe(400);
  });

  it("locks the code after too many wrong tries", async () => {
    const email = nextEmail();
    await start(email);
    const code = lastCode(email)!;
    for (let i = 0; i < SIGN_UP_OTP_ATTEMPTS; i++) {
      await verify(email, wrongCode(code));
    }
    const res = await verify(email, code);
    expect(res.status).toBe(403);
    expect(res.body.message).toBe(SIGN_UP_ERRORS.TOO_MANY_ATTEMPTS);
  });

  it("refuses an expired code", async () => {
    const email = nextEmail();
    await start(email);
    await prisma.verification.updateMany({
      where: { identifier: `sign-up-otp-${email}` },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const res = await verify(email, lastCode(email)!);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(SIGN_UP_ERRORS.OTP_EXPIRED);
  });

  it("stores the code hashed, never as sent", async () => {
    const email = nextEmail();
    await start(email);
    const row = await prisma.verification.findFirst({
      where: { identifier: `sign-up-otp-${email}` },
    });
    expect(row?.value).not.toContain(lastCode(email)!);
  });
});

describe("sign-up/complete", () => {
  it("creates a verified account with the name parts and no username, signed in", async () => {
    const email = nextEmail();
    const res = await complete({ email, token: await tokenFor(email) });
    expect(res.status).toBe(200);
    expect(typeof res.body.token).toBe("string");
    expect(res.body.user).toMatchObject({
      email,
      name: "Juan Santos Cruz",
      firstName: "Juan",
      middleName: "Santos",
      lastName: "Cruz",
      emailVerified: true,
    });

    const user = await prisma.user.findUnique({
      where: { email },
      include: { accounts: true },
    });
    expect(user).toMatchObject({ isEmailVerified: true, username: null });
    expect(user?.accounts.map((a) => a.providerId)).toEqual(["credential"]);

    // The token is a working session, and setup asks for a username.
    const profile = await request(app)
      .get("/api/v1/profile")
      .set("Authorization", `Bearer ${res.body.token}`);
    expect(profile.status).toBe(200);
    expect(profile.body.data).toMatchObject({
      firstName: "Juan",
      lastName: "Cruz",
      needsCredentialSetup: true,
    });

    // And the password signs in.
    const signIn = await request(app)
      .post("/api/v1/auth/sign-in/email")
      .send({ email, password: PASSWORD });
    expect(signIn.status).toBe(200);
  });

  it("leaves the middle name out when there is none", async () => {
    const email = nextEmail();
    const res = await complete({
      email,
      token: await tokenFor(email),
      middleName: "",
    });
    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      name: "Juan Cruz",
      middleName: null,
    });
  });

  it("takes a token once", async () => {
    const email = nextEmail();
    const token = await tokenFor(email);
    expect((await complete({ email, token })).status).toBe(200);
    const again = await complete({ email, token });
    expect(again.status).toBe(400);
  });

  it("refuses a wrong token and keeps the right one", async () => {
    const email = nextEmail();
    const token = await tokenFor(email);
    const wrong = await completeDirect({ email, token: "not-the-token" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toBe(SIGN_UP_ERRORS.SIGN_UP_EXPIRED);
    expect((await completeDirect({ email, token })).status).toBe(200);
  });

  it("refuses an expired token", async () => {
    const email = nextEmail();
    const token = await tokenFor(email);
    await prisma.verification.updateMany({
      where: { identifier: `sign-up-token-${email}` },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const res = await completeDirect({ email, token });
    expect(res.status).toBe(400);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  it("refuses a weak password and keeps the token", async () => {
    const email = nextEmail();
    const token = await tokenFor(email);
    const weak = await completeDirect({ email, token, password: "short" });
    expect(weak.status).toBe(400);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
    expect((await completeDirect({ email, token })).status).toBe(200);
  });

  it.each([
    ["firstName", { firstName: "" }],
    ["lastName", { lastName: "  " }],
  ])("refuses a missing %s, naming it", async (field, names) => {
    const email = nextEmail();
    const token = await tokenFor(email);
    const res = await completeDirect({ email, token, ...names });
    expect(res.status).toBe(400);
    expect(res.body.field).toBe(field);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });

  it("can't set a username or role through the body", async () => {
    const email = nextEmail();
    const res = await complete({
      email,
      token: await tokenFor(email),
      username: "sneaky",
      systemRole: "admin",
    });
    expect(res.status).toBe(200);
    const user = await prisma.user.findUnique({ where: { email } });
    expect(user).toMatchObject({ username: null, systemRole: "user" });
  });
});

describe("sign-up/email", () => {
  it("refuses name parts, which would not match name", async () => {
    const email = nextEmail();
    const res = await request(app).post("/api/v1/auth/sign-up/email").send({
      email,
      password: PASSWORD,
      name: "Juan Cruz",
      firstName: "Other",
    });
    expect(res.status).toBe(400);
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();
  });
});
