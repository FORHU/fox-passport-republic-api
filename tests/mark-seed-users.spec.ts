import { describe, expect, it } from "vitest";
import { choose } from "../prisma/seeder/mark-seed-users";

/** Existing accounts are marked seeded only after a person checks them (api#524). */
describe("choose", () => {
  const at = new Date("2026-11-01");
  const c = (email: string, appBookings = 0) => ({
    id: email,
    email,
    createdAt: at,
    appBookings,
  });
  const none = { skip: new Set<string>(), include: new Set<string>() };

  it("marks an account with no activity made in the app", () => {
    const { mark, leftAlone } = choose([c("jasmine.reyes@foxers.ph")], none);
    expect(mark.map((m) => m.email)).toEqual(["jasmine.reyes@foxers.ph"]);
    expect(leftAlone).toEqual([]);
  });

  it("leaves an account with app bookings alone until a person includes it", () => {
    const tester = c("Tester@Example.com", 2);
    expect(choose([tester], none).mark).toEqual([]);
    expect(choose([tester], none).leftAlone[0].why).toContain("2 booking(s)");
    expect(
      choose([tester], { ...none, include: new Set(["tester@example.com"]) })
        .mark,
    ).toEqual([tester]);
  });

  it("never marks an account a person named as real", () => {
    const { mark, leftAlone } = choose([c("owner@foxers.ph")], {
      skip: new Set(["owner@foxers.ph"]),
      include: new Set(["owner@foxers.ph"]),
    });
    expect(mark).toEqual([]);
    expect(leftAlone[0].why).toContain("SEED_USERS_SKIP");
  });
});
