import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { signTestSession } from "./helpers/test-session";
import { prisma } from "../src/utils/prisma";
import app from "../src/app";

/** api#711 / DEC-002: a passport's Token balance is private to its owner. */
describe("Passport Token balance privacy", () => {
  const runId = Math.random().toString(36).substring(7);
  const ids: string[] = [];
  let owner: { id: string; email: string };
  let other: { id: string; email: string };
  const tok = (u: { id: string; email: string }, systemRole = "user") =>
    signTestSession({
      userId: u.id,
      email: u.email,
      systemRole: systemRole as never,
      roleType: [] as never,
    });
  const get = (t?: string) => {
    const r = request(app).get(`/api/v1/passport/${owner.id}`);
    return t ? r.set("Authorization", `Bearer ${t}`) : r;
  };

  beforeAll(async () => {
    for (const tag of ["owner", "other"]) {
      const u = await prisma.user.create({
        data: {
          email: `pp_${tag}_${runId}@test.com`,
          username: `pp_${tag}_${runId}`,
          password: "pw",
          name: `PP ${tag}`,
        },
      });
      ids.push(u.id);
      if (tag === "owner") owner = u;
      else other = u;
    }
    await prisma.passport.create({
      data: { userId: owner.id, coins: 420, purchasedCoins: 100 },
    });
  });

  afterAll(async () => {
    await prisma.passport.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });

  it("hides the balance from visitors and other users", async () => {
    for (const res of [await get(), await get(tok(other))]) {
      expect(res.status).toBe(200);
      expect(res.body.data).not.toHaveProperty("coins");
      expect(res.body.data).not.toHaveProperty("purchasedCoins");
      expect(res.body.data.userId).toBe(owner.id);
    }
  });

  it("shows the balance to the owner and to an admin", async () => {
    for (const t of [tok(owner), tok(other, "admin")]) {
      const res = await get(t);
      expect(res.status).toBe(200);
      expect(res.body.data.coins).toBe(420);
      expect(res.body.data.purchasedCoins).toBe(100);
    }
  });
});
