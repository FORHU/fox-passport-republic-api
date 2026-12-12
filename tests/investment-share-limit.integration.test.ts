import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { signTestSession } from "./helpers/test-session";
import { prisma } from "../src/utils/prisma";
import app from "../src/app";

/**
 * DEC-007: accepting a revenue share is refused when the shares in force on
 * the same Venue or Event would pass 100%. Shares in their 30-day notice still
 * count. Two acceptances at once can't both slip under the limit.
 *
 * Symmetric notice: an investor's cancel of an accepted share becomes the same
 * 30-day withdrawal the owner gives; a pending share still ends at once.
 */
describe("Revenue share limit and symmetric notice", () => {
  const runId = Math.random().toString(36).substring(7);
  const users: { id: string; email: string }[] = [];
  let mayor: { id: string; email: string };
  let investors: { id: string; email: string }[] = [];
  let mayorToken: string;
  let invTokens: string[] = [];
  const venueIds: string[] = [];

  const token = (u: { id: string; email: string }, roleType: string[]) =>
    signTestSession({
      userId: u.id,
      email: u.email,
      systemRole: "user",
      roleType: roleType as never,
    });
  const makeUser = async (tag: string, roleType: string[]) => {
    const u = await prisma.user.create({
      data: {
        email: `share_${tag}_${runId}@test.com`,
        username: `share_${tag}_${runId}`,
        password: "pw",
        roleType: roleType as never,
        name: `Share ${tag}`,
      },
    });
    users.push(u);
    return u;
  };
  const makeVenue = async (name: string) => {
    const v = await prisma.venue.create({
      data: {
        name: `${name} ${runId}`,
        mayorId: mayor.id,
        address: "1 Test Street",
        city: "Test City",
        country: "Test Country",
        description: "A venue for the share-limit spec",
        category: "convention_center",
        capacity: 100,
        price: 1000,
        billingRate: "hourly",
      },
    });
    venueIds.push(v.id);
    return v.id;
  };
  const invest = async (
    i: number,
    targetVenueId: string,
    revenueSharePercent: number,
  ) => {
    const res = await request(app)
      .post("/api/v1/investments")
      .set("Authorization", `Bearer ${invTokens[i]}`)
      .send({
        type: "venue_equity",
        title: "Share",
        description: "A revenue share for the limit spec.",
        monetaryValue: 1000,
        broadcastToFeed: false,
        targetVenueId,
        revenueSharePercent,
      });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  };
  const act = (id: string, verb: string, t: string) =>
    request(app)
      .patch(`/api/v1/investments/${id}/${verb}`)
      .set("Authorization", `Bearer ${t}`);
  const accept = (id: string) => act(id, "accept", mayorToken);

  beforeAll(async () => {
    mayor = await makeUser("mayor", ["venueFoxer"]);
    mayorToken = token(mayor, ["venueFoxer"]);
    for (let i = 0; i < 4; i++) {
      const u = await makeUser(`inv${i}`, ["investor", "providerFoxer"]);
      investors.push(u);
      invTokens.push(token(u, ["investor", "providerFoxer"]));
    }
  });

  afterAll(async () => {
    const ids = users.map((u) => u.id);
    await prisma.partnerInvestment.deleteMany({
      where: { partnerId: { in: ids } },
    });
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.venue.deleteMany({ where: { id: { in: venueIds } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });

  it("refuses an acceptance that would pass 100%, and changes nothing", async () => {
    const v = await makeVenue("Over");
    const a = await invest(0, v, 60);
    const b = await invest(1, v, 50);
    expect((await accept(a)).status).toBe(200);
    const res = await accept(b);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/at most 40%/);
    const row = await prisma.partnerInvestment.findUniqueOrThrow({
      where: { id: b },
    });
    expect(row.ownerAcceptedAt).toBeNull();
  });

  it("allows exactly 100%, counted in hundredths", async () => {
    const v = await makeVenue("Exact");
    const a = await invest(0, v, 33.33);
    const b = await invest(1, v, 66.67);
    expect((await accept(a)).status).toBe(200);
    expect((await accept(b)).status).toBe(200);
    const c = await invest(2, v, 0.01);
    expect((await accept(c)).status).toBe(409);
  });

  it("still counts a share that is in its 30-day notice", async () => {
    const v = await makeVenue("Notice");
    const a = await invest(0, v, 70);
    expect((await accept(a)).status).toBe(200);
    expect((await act(a, "withdraw", mayorToken)).status).toBe(200);
    const b = await invest(1, v, 40);
    expect((await accept(b)).status).toBe(409);
  });

  it("no longer counts a share whose notice has ended", async () => {
    const v = await makeVenue("Ended");
    const a = await invest(0, v, 70);
    expect((await accept(a)).status).toBe(200);
    await prisma.partnerInvestment.update({
      where: { id: a },
      data: { shareEndsAt: new Date(Date.now() - 1000) },
    });
    const b = await invest(1, v, 40);
    expect((await accept(b)).status).toBe(200);
  });

  it("lets only one of two simultaneous acceptances through", async () => {
    const v = await makeVenue("Race");
    const ids = [
      await invest(0, v, 60),
      await invest(1, v, 60),
      await invest(2, v, 60),
    ];
    const results = await Promise.all(ids.map((id) => accept(id)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);
    const accepted = await prisma.partnerInvestment.count({
      where: { id: { in: ids }, ownerAcceptedAt: { not: null } },
    });
    expect(accepted).toBe(1);
  });

  it("ends a pending share at once when the investor cancels", async () => {
    const v = await makeVenue("Pending");
    const a = await invest(3, v, 10);
    expect((await act(a, "cancel", invTokens[3])).status).toBe(200);
    const row = await prisma.partnerInvestment.findUniqueOrThrow({
      where: { id: a },
    });
    expect(row.status).not.toBe("active");
  });

  it("turns an investor's cancel of an accepted share into a 30-day withdrawal", async () => {
    const v = await makeVenue("Symmetric");
    const a = await invest(3, v, 20);
    expect((await accept(a)).status).toBe(200);
    const before = Date.now();
    const res = await act(a, "cancel", invTokens[3]);
    expect(res.status).toBe(200);
    const row = await prisma.partnerInvestment.findUniqueOrThrow({
      where: { id: a },
    });
    expect(row.status).toBe("active");
    expect(row.shareEndsAt).not.toBeNull();
    const days = (row.shareEndsAt!.getTime() - before) / 86400000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
    const note = await prisma.notification.findFirst({
      where: {
        userId: mayor.id,
        type: "investment_share_withdrawn_by_investor",
      },
    });
    expect(note).not.toBeNull();
    const again = await act(a, "cancel", invTokens[3]);
    expect(again.status).toBe(409);
    const end = await prisma.partnerInvestment.findUniqueOrThrow({
      where: { id: a },
    });
    expect(end.shareEndsAt!.getTime()).toBe(row.shareEndsAt!.getTime());
  });

  it("refuses archive and delete while a share is in force", async () => {
    const v = await makeVenue("Guard");
    const a = await invest(3, v, 5);
    expect((await accept(a)).status).toBe(200);
    expect((await act(a, "archive", invTokens[3])).status).toBe(409);
    const del = await request(app)
      .delete(`/api/v1/investments/${a}`)
      .set("Authorization", `Bearer ${invTokens[3]}`);
    expect(del.status).toBe(409);
    const row = await prisma.partnerInvestment.findUniqueOrThrow({
      where: { id: a },
    });
    expect(row.status).toBe("active");
  });

  it("refuses a cancel from anyone but the investor", async () => {
    const v = await makeVenue("Authz");
    const a = await invest(3, v, 5);
    expect((await accept(a)).status).toBe(200);
    const res = await act(a, "cancel", invTokens[0]);
    expect([403, 404]).toContain(res.status);
    const row = await prisma.partnerInvestment.findUniqueOrThrow({
      where: { id: a },
    });
    expect(row.shareEndsAt).toBeNull();
  });
});
