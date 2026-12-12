import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { signTestSession } from "./helpers/test-session";

const passport = vi.hoisted(() => ({
  value: {
    userId: "passport-owner",
    coins: 731,
    purchasedCoins: 94,
    paths: [],
    stamps: [],
  },
  getByUserId: vi.fn(async () => passport.value),
}));

// Importing the full Express app normally opens the configured DB and Redis
// connections. Route authorization is under test here; keep the test local.
vi.mock("../src/setup", () => ({ default: vi.fn() }));

vi.mock("../src/modules/passport/passport.service", async () => {
  const actual = await vi.importActual<
    typeof import("../src/modules/passport/passport.service")
  >("../src/modules/passport/passport.service");
  return {
    default: class extends actual.default {
      static getByUserId = passport.getByUserId;
    },
  };
});

const { default: app } = await import("../src/app");

const bearer = (userId: string, systemRole = "user") =>
  `Bearer ${signTestSession({
    userId,
    email: `${userId}@test.local`,
    systemRole,
    roleType: [],
  })}`;

describe("GET /api/v1/passport/:userId balance privacy", () => {
  it.each([
    ["anonymous", undefined],
    ["another Citizen", bearer("other-citizen")],
    ["Admin Secretary", bearer("secretary", "admin_secretary")],
  ])(
    "hides earned and purchased Tokens from %s",
    async (_caller, authorization) => {
      let req = request(app).get("/api/v1/passport/passport-owner");
      if (authorization) req = req.set("Authorization", authorization);

      const response = await req;

      expect(response.status).toBe(200);
      expect(response.body.data).not.toHaveProperty("coins");
      expect(response.body.data).not.toHaveProperty("purchasedCoins");
      expect(response.body.data.paths).toEqual([]);
    },
  );

  it.each([
    ["the owner", bearer("passport-owner")],
    ["an authorized Admin", bearer("support-admin", "admin")],
  ])("shows balances to %s", async (_caller, authorization) => {
    const response = await request(app)
      .get("/api/v1/passport/passport-owner")
      .set("Authorization", authorization);

    expect(response.status).toBe(200);
    expect(response.body.data.coins).toBe(731);
    expect(response.body.data.purchasedCoins).toBe(94);
  });
});
