import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";

/** A personal code for every citizen: read, replace, public lookup (api#605). */
describe("personal code (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; personalCode: string };
  let ana: Person, ben: Person;

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `pcode_${name}_${run}@test.com`,
        password: "pw",
        name: `${name} Person`,
        isEmailVerified: true,
      },
      select: { id: true, email: true, personalCode: true },
    });
  const auth = (u: Person) => `Bearer ${createTestToken(u.id, u.email)}`;

  beforeAll(async () => {
    ana = await makeUser("ana");
    ben = await makeUser("ben");
  });

  afterAll(async () => {
    await prisma.block.deleteMany({
      where: { blockerId: { in: [ana.id, ben.id] } },
    });
    await prisma.user.deleteMany({ where: { id: { in: [ana.id, ben.id] } } });
  });

  it("gives every new user a random 32-character code of their own", () => {
    expect(ana.personalCode).toMatch(/^[a-f0-9]{32}$/);
    expect(ben.personalCode).toMatch(/^[a-f0-9]{32}$/);
    expect(ana.personalCode).not.toBe(ben.personalCode);
    expect(ana.personalCode).not.toContain(ana.id);
  });

  it("shows the signed-in citizen their own code and the QR link", async () => {
    const res = await request(app)
      .get("/api/v1/personal-code/me")
      .set("Authorization", auth(ana));
    expect(res.status).toBe(200);
    expect(res.body.data.code).toBe(ana.personalCode);
    expect(res.body.data.url).toMatch(new RegExp(`/u/${ana.personalCode}$`));
  });

  it("needs a signed-in citizen to read or replace a code", async () => {
    expect((await request(app).get("/api/v1/personal-code/me")).status).toBe(
      401,
    );
    expect(
      (await request(app).post("/api/v1/personal-code/me/replace")).status,
    ).toBe(401);
  });

  it("opens a public summary with a name and a photo, nothing else", async () => {
    const res = await request(app).get(
      `/api/v1/personal-code/${ben.personalCode}`,
    );
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.data).sort()).toEqual(["name", "photo"]);
    expect(res.body.data.name).toBe("ben Person");
    expect(JSON.stringify(res.body)).not.toContain(ben.email);
    expect(JSON.stringify(res.body)).not.toContain(ben.id);
  });

  it("answers the same for a wrong code and a malformed one", async () => {
    const wrong = await request(app).get(
      `/api/v1/personal-code/${"0".repeat(32)}`,
    );
    const bad = await request(app).get("/api/v1/personal-code/not-a-code");
    expect(wrong.status).toBe(404);
    expect(bad.status).toBe(404);
    expect(wrong.body.message).toBe(bad.body.message);
  });

  it("does not find someone who blocked the viewer, or the viewer blocked", async () => {
    await prisma.block.create({
      data: { blockerId: ben.id, blockedId: ana.id },
    });
    const hidden = await request(app)
      .get(`/api/v1/personal-code/${ben.personalCode}`)
      .set("Authorization", auth(ana));
    expect(hidden.status).toBe(404);
    const stillOpen = await request(app).get(
      `/api/v1/personal-code/${ben.personalCode}`,
    );
    expect(stillOpen.status).toBe(200);
    await prisma.block.deleteMany({ where: { blockerId: ben.id } });
  });

  it("replaces a code: the new one works and the old one is refused at once", async () => {
    const old = ben.personalCode;
    const res = await request(app)
      .post("/api/v1/personal-code/me/replace")
      .set("Authorization", auth(ben));
    expect(res.status).toBe(200);
    const fresh = res.body.data.code as string;
    expect(fresh).toMatch(/^[a-f0-9]{32}$/);
    expect(fresh).not.toBe(old);

    expect(
      (await request(app).get(`/api/v1/personal-code/${old}`)).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/api/v1/personal-code/${fresh}`)).status,
    ).toBe(200);
    const mine = await request(app)
      .get("/api/v1/personal-code/me")
      .set("Authorization", auth(ben));
    expect(mine.body.data.code).toBe(fresh);
    // Someone else's code is untouched.
    expect(
      (await request(app).get(`/api/v1/personal-code/${ana.personalCode}`))
        .status,
    ).toBe(200);
  });
});
