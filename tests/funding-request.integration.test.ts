import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { signTestSession } from "./helpers/test-session";
import { prisma } from "../src/utils/prisma";
import app from "../src/app";

/**
 * api#537 phase 4 over HTTP: an Event Foxer posts a funding request for their
 * Event, every Investor sees it, and an Investor's proposal answers it.
 */
describe("Funding requests", () => {
  const runId = Math.random().toString(36).substring(7);
  let foxer: { id: string; email: string };
  let investor: { id: string; email: string };
  let citizen: { id: string; email: string };
  let eventId: string;
  let foxerToken: string;
  let investorToken: string;
  let citizenToken: string;
  let requestId: string;

  const makeUser = (tag: string, roleType: string[]) =>
    prisma.user.create({
      data: {
        email: `funding_${tag}_${runId}@test.com`,
        username: `funding_${tag}_${runId}`,
        password: "pw",
        roleType: roleType as never,
        name: `Funding ${tag}`,
      },
    });
  const token = (u: { id: string; email: string }, roleType: string[]) =>
    signTestSession({
      userId: u.id,
      email: u.email,
      systemRole: "user",
      roleType: roleType as never,
    });

  beforeAll(async () => {
    foxer = await makeUser("foxer", ["eventFoxer"]);
    investor = await makeUser("investor", ["investor", "providerFoxer"]);
    citizen = await makeUser("citizen", []);
    eventId = (
      await prisma.event.create({
        data: {
          name: `Funding Gala ${runId}`,
          clientId: foxer.id,
          organizerId: foxer.id,
          description: "Desc",
          eventCategory: "corporate",
          startAt: new Date(Date.now() + 7 * 864e5),
          endAt: new Date(Date.now() + 7 * 864e5 + 3600000),
          guestCount: 50,
          totalAmount: 0,
        },
      })
    ).id;
    foxerToken = token(foxer, ["eventFoxer"]);
    investorToken = token(investor, ["investor", "providerFoxer"]);
    citizenToken = token(citizen, []);
  });

  afterAll(async () => {
    const ids = [foxer.id, investor.id, citizen.id];
    await prisma.partnershipProposal.deleteMany({
      where: { partnerId: investor.id },
    });
    await prisma.fundingRequest.deleteMany({
      where: { requesterId: foxer.id },
    });
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });

  it("lets an Event Foxer ask for funds for their Event", async () => {
    const res = await request(app)
      .post("/api/v1/funding-requests")
      .set("Authorization", `Bearer ${foxerToken}`)
      .send({
        eventId,
        purpose: "Cover the venue's price for the gala night",
        needs: "funds",
        amountNeeded: 15000,
      });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: "open", eventId });
    requestId = res.body.data.id;
  });

  it("shows open requests to Investors only", async () => {
    const inv = await request(app)
      .get("/api/v1/funding-requests/open")
      .set("Authorization", `Bearer ${investorToken}`);
    expect(inv.status).toBe(200);
    expect(inv.body.data.items.map((r: { id: string }) => r.id)).toContain(
      requestId,
    );

    const cit = await request(app)
      .get("/api/v1/funding-requests/open")
      .set("Authorization", `Bearer ${citizenToken}`);
    expect(cit.status).toBe(403);
  });

  it("refuses a proposal that answers the request but targets another Event", async () => {
    const venue = await prisma.venue.findFirst({ select: { id: true } });
    if (!venue) return;
    const res = await request(app)
      .post("/api/v1/partnerships/proposals")
      .set("Authorization", `Bearer ${investorToken}`)
      .send({
        targetVenueId: venue.id,
        fundingRequestId: requestId,
        partnershipType: "investment",
        title: "Wrong target",
        description: "Should be refused",
      });
    expect(res.status).toBe(400);
  });

  it("answers the request with a proposal and tells the Event Foxer", async () => {
    const res = await request(app)
      .post("/api/v1/partnerships/proposals")
      .set("Authorization", `Bearer ${investorToken}`)
      .send({
        targetEventId: eventId,
        fundingRequestId: requestId,
        partnershipType: "investment",
        title: "Gala funding",
        description: "I'll cover the venue for a share.",
        proposedAmount: 15000,
        revenueSharePercent: 10,
      });
    expect(res.status).toBe(201);
    expect(res.body.data.fundingRequestId).toBe(requestId);

    const fr = await prisma.fundingRequest.findUniqueOrThrow({
      where: { id: requestId },
    });
    expect(fr.status).toBe("answered");

    const note = await prisma.notification.findFirst({
      where: { userId: foxer.id, type: "funding_request_answered" },
    });
    expect(note).not.toBeNull();
  });

  it("lets the Event Foxer close it, and then refuses new answers", async () => {
    const closed = await request(app)
      .patch(`/api/v1/funding-requests/${requestId}/close`)
      .set("Authorization", `Bearer ${foxerToken}`);
    expect(closed.status).toBe(200);
    expect(closed.body.data.status).toBe("closed");

    const late = await request(app)
      .post("/api/v1/partnerships/proposals")
      .set("Authorization", `Bearer ${investorToken}`)
      .send({
        targetEventId: eventId,
        fundingRequestId: requestId,
        partnershipType: "sponsorship",
        title: "Too late",
        description: "After closing",
      });
    expect(late.status).toBe(400);
  });
});
