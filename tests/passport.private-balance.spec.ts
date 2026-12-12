import { describe, it, expect, afterEach } from "vitest";
import PassportCtrl from "../src/modules/passport/passport.controller";
import PassportSvc from "../src/modules/passport/passport.service";

/**
 * DEC-002 (owner, 2026-12-12): a Token balance is private. Anyone may read a
 * passport's stamps, paths and badges; only its owner sees `coins` and
 * `purchasedCoins`.
 */
const original = PassportSvc.getByUserId;

const passport = {
  id: "p1",
  userId: "owner",
  coins: 120,
  purchasedCoins: 40,
  perks: [],
  paths: [],
  stamps: [],
  userBadges: [],
};

function call(viewer?: string) {
  const res = {
    statusCode: 0,
    payload: undefined as unknown as { data: Record<string, unknown> },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(p: { data: Record<string, unknown> }) {
      this.payload = p;
      return this;
    },
  };
  const req = {
    params: { userId: "owner" },
    user: viewer ? { userId: viewer } : undefined,
  };
  return PassportCtrl.getPassportByUserId(req as never, res as never).then(
    () => res,
  );
}

describe("GET /passport/:userId hides the Token balance from others (DEC-002)", () => {
  afterEach(() => {
    PassportSvc.getByUserId = original;
  });
  const stub = () => {
    PassportSvc.getByUserId = (async () =>
      passport) as unknown as typeof PassportSvc.getByUserId;
  };

  it("shows the owner their balance", async () => {
    stub();
    const res = await call("owner");
    expect(res.statusCode).toBe(200);
    expect(res.payload.data).toMatchObject({ coins: 120, purchasedCoins: 40 });
  });

  it("hides it from another signed-in user, keeping stamps and badges", async () => {
    stub();
    const res = await call("someone-else");
    expect(res.statusCode).toBe(200);
    expect(res.payload.data).not.toHaveProperty("coins");
    expect(res.payload.data).not.toHaveProperty("purchasedCoins");
    expect(res.payload.data).toHaveProperty("stamps");
    expect(res.payload.data).toHaveProperty("userBadges");
  });

  it("hides it from a visitor who is not signed in", async () => {
    stub();
    const res = await call();
    expect(res.payload.data).not.toHaveProperty("coins");
  });
});
