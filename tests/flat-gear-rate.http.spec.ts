import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";

/**
 * `flat` is a gear rate only (api#859, B7): one price for the booking,
 * whatever the quantity. Gear can be listed with it; a service can't.
 */
describe("the flat rate", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const email = `flat-rate-${run}@test.com`;
  let supplier = "";
  let token = "";

  beforeAll(async () => {
    supplier = (
      await prisma.user.create({
        data: {
          email,
          username: `flat_rate_${run}`,
          password: "pw",
          name: "Flat Rate",
          isEmailVerified: true,
          roleType: ["providerFoxer"],
        },
      })
    ).id;
    token = createTestToken(supplier, email, ["providerFoxer"]);
  });

  afterAll(async () => {
    await prisma.asset.deleteMany({ where: { ownerId: supplier } });
    await prisma.service.deleteMany({ where: { ownerId: supplier } });
    await prisma.user.deleteMany({ where: { id: supplier } });
  });

  const post = (path: string, body: object) =>
    request(app)
      .post(`/api/v1${path}`)
      .set("Authorization", `Bearer ${token}`)
      .send(body);

  it("can be a gear listing's rate", async () => {
    const res = await post("/asset/create", {
      category: "equipment",
      name: `Chairs ${run}`,
      price: 500,
      billingRate: "flat",
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const stored = await prisma.asset.findFirstOrThrow({
      where: { ownerId: supplier },
    });
    expect(stored.billingRate).toBe("flat");
  });

  it("can't be a service's rate", async () => {
    const res = await post("/service/create", {
      category: "catering",
      name: `Buffet ${run}`,
      price: 500,
      billingRate: "flat",
    });
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/billingRate/);
    expect(await prisma.service.count({ where: { ownerId: supplier } })).toBe(
      0,
    );
  });
});
