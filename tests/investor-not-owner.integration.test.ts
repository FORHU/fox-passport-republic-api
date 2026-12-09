import { afterAll, describe, expect, it } from "vitest";
import { RoleType } from "@prisma/client";
import { prisma } from "../src/utils/prisma";

/**
 * api#628: the database itself refuses an account that is an Investor and a
 * Venue Foxer or Event Foxer (`users_investor_not_owner`), on create and on
 * update, the same way `users_investor_is_provider` holds rule 1.
 */
describe("users_investor_not_owner", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const created: string[] = [];

  const makeUser = async (name: string, roleType: RoleType[]) => {
    const u = await prisma.user.create({
      data: {
        email: `ino-${name}-${run}@test.com`,
        username: `ino_${name}_${run}`,
        password: "pw",
        name,
        isEmailVerified: true,
        roleType,
      },
    });
    created.push(u.id);
    return u;
  };

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: { in: created } } });
  });

  it("accepts an Investor who is a Provider Foxer", async () => {
    const u = await makeUser("investor", [
      RoleType.investor,
      RoleType.providerFoxer,
    ]);
    expect(u.roleType).toContain(RoleType.investor);
  });

  it("accepts a Venue and Event Foxer who is not an Investor", async () => {
    const u = await makeUser("owner", [
      RoleType.venueFoxer,
      RoleType.eventFoxer,
      RoleType.providerFoxer,
    ]);
    expect(u.roleType).toContain(RoleType.venueFoxer);
  });

  it.each([
    ["a Venue Foxer", RoleType.venueFoxer],
    ["an Event Foxer", RoleType.eventFoxer],
  ])("refuses creating an Investor who is %s", async (_, role) => {
    await expect(
      makeUser(`mixed_${role}`, [
        RoleType.investor,
        RoleType.providerFoxer,
        role,
      ]),
    ).rejects.toThrow(/users_investor_not_owner/);
  });

  it("refuses adding Investor to a Venue Foxer", async () => {
    const u = await makeUser("venue", [
      RoleType.venueFoxer,
      RoleType.providerFoxer,
    ]);
    await expect(
      prisma.user.update({
        where: { id: u.id },
        data: { roleType: { push: RoleType.investor } },
      }),
    ).rejects.toThrow(/users_investor_not_owner/);
  });
});
