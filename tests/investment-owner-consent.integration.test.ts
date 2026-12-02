import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { signTestSession } from "./helpers/test-session";
import { prisma } from "../src/utils/prisma";
import app from "../src/app";
import PayoutSvc from "../src/modules/payout/payout.service";

/**
 * api#537 phase 1: an investor's revenue share comes out of a Venue's or
 * Event's payout only after its Mayor or Event Owner accepts. The bug this
 * guards: any investor could name any target with up to 100% and the next
 * payout paid them, with no consent at all.
 */
describe("Investment owner consent", () => {
  const runId = Math.random().toString(36).substring(7);
  let investor: { id: string; email: string };
  let mayor: { id: string; email: string };
  let stranger: { id: string; email: string };
  let venueId: string;
  let otherVenueId: string;
  let eventId: string;
  let investorToken: string;
  let mayorToken: string;
  let strangerToken: string;

  const token = (u: { id: string; email: string }, roleType: string[]) =>
    signTestSession({
      userId: u.id,
      email: u.email,
      systemRole: "user",
      roleType: roleType as never,
    });

  const makeUser = (tag: string, roleType: string[]) =>
    prisma.user.create({
      data: {
        email: `consent_${tag}_${runId}@test.com`,
        username: `consent_${tag}_${runId}`,
        password: "pw",
        roleType: roleType as never,
        name: `Consent ${tag}`,
      },
    });

  const makeVenue = (name: string) =>
    prisma.venue.create({
      data: {
        name: `${name} ${runId}`,
        mayorId: mayor.id,
        address: "1 Test Street",
        city: "Test City",
        country: "Test Country",
        description: "A venue for the owner-consent spec",
        category: "convention_center",
        capacity: 100,
        price: 1000,
        billingRate: "hourly",
      },
    });

  const invest = (body: Record<string, unknown>) =>
    request(app)
      .post("/api/v1/investments")
      .set("Authorization", `Bearer ${investorToken}`)
      .send({
        type: "venue_equity",
        title: "Land beside the venue",
        description: "A lot the venue can use for parking.",
        monetaryValue: 50000,
        broadcastToFeed: false,
        ...body,
      });

  const split = (targetVenueId: string) =>
    PayoutSvc.resolveInvestorSplit(prisma, 1000, { targetVenueId });

  beforeAll(async () => {
    investor = await makeUser("investor", ["investor", "providerFoxer"]);
    mayor = await makeUser("mayor", ["venueFoxer"]);
    stranger = await makeUser("stranger", []);
    venueId = (await makeVenue("Consent Venue")).id;
    otherVenueId = (await makeVenue("Other Venue")).id;
    eventId = (
      await prisma.event.create({
        data: {
          name: `Consent Event ${runId}`,
          clientId: mayor.id,
          organizerId: mayor.id,
          description: "Desc",
          eventCategory: "corporate",
          startAt: new Date(),
          endAt: new Date(Date.now() + 3600000),
          guestCount: 10,
          totalAmount: 0,
        },
      })
    ).id;
    investorToken = token(investor, ["investor", "providerFoxer"]);
    mayorToken = token(mayor, ["venueFoxer"]);
    strangerToken = token(stranger, []);
  });

  afterAll(async () => {
    const ids = [investor.id, mayor.id, stranger.id];
    await prisma.partnerInvestment.deleteMany({
      where: { partnerId: investor.id },
    });
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.venue.deleteMany({
      where: { id: { in: [venueId, otherVenueId] } },
    });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });

  it("starts a revenue share as pending, and it takes nothing from payouts", async () => {
    const res = await invest({
      targetVenueId: venueId,
      revenueSharePercent: 40,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.ownerAcceptance).toBe("pending");
    expect(res.body.data.ownerAcceptedAt).toBeNull();

    const { ownerAmount, investorCuts } = await split(venueId);
    expect(investorCuts).toEqual([]);
    expect(ownerAmount).toBe(1000);
  });

  it("tells the owner an investment is waiting", async () => {
    const note = await prisma.notification.findFirst({
      where: { userId: mayor.id, type: "investment_pending_acceptance" },
    });
    expect(note).not.toBeNull();
  });

  it("lists it for the owner, pending first, and for no one else", async () => {
    const mine = await request(app)
      .get("/api/v1/investments/incoming")
      .set("Authorization", `Bearer ${mayorToken}`);
    expect(mine.status).toBe(200);
    expect(mine.body.data[0]).toMatchObject({
      targetVenueId: venueId,
      ownerAcceptance: "pending",
    });

    const theirs = await request(app)
      .get("/api/v1/investments/incoming")
      .set("Authorization", `Bearer ${strangerToken}`);
    expect(theirs.status).toBe(200);
    expect(theirs.body.data).toEqual([]);
  });

  it("lets only the target's owner accept", async () => {
    const inv = await prisma.partnerInvestment.findFirstOrThrow({
      where: { partnerId: investor.id, targetVenueId: venueId },
    });

    for (const t of [strangerToken, investorToken]) {
      const res = await request(app)
        .patch(`/api/v1/investments/${inv.id}/accept`)
        .set("Authorization", `Bearer ${t}`);
      expect(res.status).toBe(403);
    }

    const ok = await request(app)
      .patch(`/api/v1/investments/${inv.id}/accept`)
      .set("Authorization", `Bearer ${mayorToken}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.ownerAcceptance).toBe("accepted");

    const row = await prisma.partnerInvestment.findUniqueOrThrow({
      where: { id: inv.id },
    });
    expect(row.ownerAcceptedById).toBe(mayor.id);
  });

  it("pays the share once accepted", async () => {
    const { ownerAmount, investorCuts } = await split(venueId);
    expect(investorCuts).toEqual([{ partnerId: investor.id, amount: 400 }]);
    expect(ownerAmount).toBe(600);
  });

  it("refuses to accept the same investment twice", async () => {
    const inv = await prisma.partnerInvestment.findFirstOrThrow({
      where: { partnerId: investor.id, targetVenueId: venueId },
    });
    const res = await request(app)
      .patch(`/api/v1/investments/${inv.id}/accept`)
      .set("Authorization", `Bearer ${mayorToken}`);
    expect(res.status).toBe(409);
  });

  it("lets the owner decline, and a declined share never pays", async () => {
    const created = await invest({
      targetVenueId: otherVenueId,
      revenueSharePercent: 25,
    });
    const id = created.body.data.id;

    const res = await request(app)
      .patch(`/api/v1/investments/${id}/decline`)
      .set("Authorization", `Bearer ${mayorToken}`);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("declined");

    const { investorCuts } = await split(otherVenueId);
    expect(investorCuts).toEqual([]);

    const note = await prisma.notification.findFirst({
      where: { userId: investor.id, type: "investment_declined" },
    });
    expect(note).not.toBeNull();
  });

  it("answers 404 for a target that doesn't exist", async () => {
    const res = await invest({
      targetVenueId: "00000000-0000-4000-8000-000000000000",
      revenueSharePercent: 10,
    });
    expect(res.status).toBe(404);
  });

  it("refuses one revenue share across a Venue and an Event", async () => {
    const res = await invest({
      targetVenueId: venueId,
      targetEventId: eventId,
      revenueSharePercent: 10,
    });
    expect(res.status).toBe(400);
  });

  it("needs no acceptance for a pledge without a share", async () => {
    const res = await invest({ targetEventId: eventId });
    expect(res.status).toBe(201);
    expect(res.body.data.ownerAcceptance).toBe("not_needed");
  });
});
