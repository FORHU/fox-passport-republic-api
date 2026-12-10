import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { signTestSession } from "./helpers/test-session";
import { prisma } from "../src/utils/prisma";
import app from "../src/app";
import PayoutSvc from "../src/modules/payout/payout.service";
import InvestmentSvc, {
  WITHDRAWAL_NOTICE_DAYS,
} from "../src/modules/investment/investment.service";

/**
 * api#630 (ADR 0014): a Venue's Mayor withdraws an accepted revenue share
 * with 30 days' notice and can't cancel it. A booking paid before the end
 * date still pays the share; one paid at or after it doesn't; payouts
 * already made are untouched. The investor hears at withdrawal and at the end.
 */
describe("Withdrawing a revenue share", () => {
  const runId = Math.random().toString(36).substring(7);
  const DAY = 24 * 60 * 60 * 1000;
  let investor: { id: string; email: string };
  let mayor: { id: string; email: string };
  let stranger: { id: string; email: string };
  let venueId: string;
  let pendingVenueId: string;
  let investorToken: string;
  let mayorToken: string;
  let strangerToken: string;
  let acceptedId: string;
  let pendingId: string;
  let paidPayoutId: string;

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
        email: `withdraw_${tag}_${runId}@test.com`,
        username: `withdraw_${tag}_${runId}`,
        password: "pw",
        roleType: roleType as never,
        name: `Withdraw ${tag}`,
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
        description: "A venue for the withdrawal spec",
        category: "convention_center",
        capacity: 100,
        price: 1000,
        billingRate: "hourly",
      },
    });

  const invest = (targetVenueId: string, revenueSharePercent: number) =>
    request(app)
      .post("/api/v1/investments")
      .set("Authorization", `Bearer ${investorToken}`)
      .send({
        type: "venue_equity",
        title: "Stage for the venue",
        description: "A stage the venue can use.",
        monetaryValue: 50000,
        broadcastToFeed: false,
        targetVenueId,
        revenueSharePercent,
      });

  const withdraw = (id: string, t: string) =>
    request(app)
      .patch(`/api/v1/investments/${id}/withdraw`)
      .set("Authorization", `Bearer ${t}`);

  const split = (paidAt: Date) =>
    PayoutSvc.resolveInvestorSplit(
      prisma,
      1000,
      { targetVenueId: venueId },
      paidAt,
    );

  beforeAll(async () => {
    investor = await makeUser("investor", ["investor", "providerFoxer"]);
    mayor = await makeUser("mayor", ["venueFoxer"]);
    stranger = await makeUser("stranger", []);
    venueId = (await makeVenue("Withdraw Venue")).id;
    pendingVenueId = (await makeVenue("Pending Venue")).id;
    investorToken = token(investor, ["investor", "providerFoxer"]);
    mayorToken = token(mayor, ["venueFoxer"]);
    strangerToken = token(stranger, []);

    acceptedId = (await invest(venueId, 40)).body.data.id;
    const accepted = await request(app)
      .patch(`/api/v1/investments/${acceptedId}/accept`)
      .set("Authorization", `Bearer ${mayorToken}`);
    expect(accepted.status).toBe(200);
    pendingId = (await invest(pendingVenueId, 20)).body.data.id;

    // A share already paid out before the withdrawal.
    paidPayoutId = (
      await prisma.payout.create({
        data: {
          providerId: investor.id,
          sourceType: "investor_revenue_share",
          sourceId: `withdraw-paid-${runId}`,
          allocationAmount: 400,
          payoutAmount: 400,
          status: "paid",
          paidAt: new Date(),
        },
      })
    ).id;
  });

  afterAll(async () => {
    const ids = [investor.id, mayor.id, stranger.id];
    await prisma.payout.deleteMany({ where: { providerId: investor.id } });
    await prisma.partnerInvestment.deleteMany({
      where: { partnerId: investor.id },
    });
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.venue.deleteMany({
      where: { id: { in: [venueId, pendingVenueId] } },
    });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });

  it("lets only the target's owner withdraw", async () => {
    for (const t of [strangerToken, investorToken]) {
      expect((await withdraw(acceptedId, t)).status).toBe(403);
    }
  });

  it("refuses a share that isn't accepted yet: decline it instead", async () => {
    const res = await withdraw(pendingId, mayorToken);
    expect(res.status).toBe(400);
  });

  it("withdraws with 30 days' notice and tells the investor the end date", async () => {
    const before = Date.now();
    const res = await withdraw(acceptedId, mayorToken);
    expect(res.status).toBe(200);
    expect(res.body.data.ownerAcceptance).toBe("accepted");

    const row = await prisma.partnerInvestment.findUniqueOrThrow({
      where: { id: acceptedId },
    });
    expect(row.withdrawnById).toBe(mayor.id);
    const notice = row.shareEndsAt!.getTime() - row.withdrawnAt!.getTime();
    expect(notice).toBe(WITHDRAWAL_NOTICE_DAYS * DAY);
    expect(row.withdrawnAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);

    const note = await prisma.notification.findFirst({
      where: { userId: investor.id, type: "investment_share_withdrawn" },
    });
    expect(note).not.toBeNull();
  });

  it("can't be withdrawn twice, so there is nothing to cancel or restart", async () => {
    expect((await withdraw(acceptedId, mayorToken)).status).toBe(409);
  });

  it("still pays the share for a booking paid during the notice period", async () => {
    const { investorCuts, ownerAmount } = await split(new Date());
    expect(investorCuts).toEqual([{ partnerId: investor.id, amount: 400 }]);
    expect(ownerAmount).toBe(600);
  });

  it("pays nothing for a booking paid at or after the end date", async () => {
    const row = await prisma.partnerInvestment.findUniqueOrThrow({
      where: { id: acceptedId },
    });
    for (const paidAt of [
      row.shareEndsAt!,
      new Date(row.shareEndsAt!.getTime() + DAY),
    ]) {
      const { investorCuts, ownerAmount } = await split(paidAt);
      expect(investorCuts).toEqual([]);
      expect(ownerAmount).toBe(1000);
    }
  });

  it("leaves payouts already made untouched", async () => {
    const payout = await prisma.payout.findUniqueOrThrow({
      where: { id: paidPayoutId },
    });
    expect(payout.status).toBe("paid");
    expect(payout.payoutAmount.toNumber()).toBe(400);
  });

  it("tells the investor once when the share has ended", async () => {
    await prisma.partnerInvestment.update({
      where: { id: acceptedId },
      data: { shareEndsAt: new Date(Date.now() - 1000) },
    });
    const now = new Date();
    expect(await InvestmentSvc.notifyEndedShares(now)).toBeGreaterThanOrEqual(
      1,
    );
    expect(await InvestmentSvc.notifyEndedShares(now)).toBe(0);

    const notes = await prisma.notification.count({
      where: { userId: investor.id, type: "investment_share_ended" },
    });
    expect(notes).toBe(1);
  });
});
