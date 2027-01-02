import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { prisma } from "../src/utils/prisma";
import { PartnershipSvc } from "../src/modules/partnership/partnership.service";
import { PartnershipProposalStatus, PartnershipType } from "@prisma/client";
import { AuthenticatedUser } from "../src/types/auth";

async function releaseCompetingProposalWrites<T>(
  proposalId: string,
  actions: (() => Promise<T>)[],
) {
  let signalLocked!: () => void;
  const locked = new Promise<void>((resolve) => {
    signalLocked = resolve;
  });
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const blocker = prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM "partnership_proposals" WHERE id = ${proposalId} FOR UPDATE`;
    signalLocked();
    await hold;
  });
  await locked;

  const outcomes = Promise.allSettled(actions.map((action) => action()));
  let waiting = false;
  try {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const rows = await prisma.$queryRaw<{ count: bigint }[]>`
        SELECT count(*) AS count
        FROM pg_stat_activity
        WHERE wait_event_type = 'Lock'
          AND query ILIKE '%UPDATE%partnership_proposals%'
      `;
      if (Number(rows[0]?.count ?? 0) >= actions.length) {
        waiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally {
    release();
  }
  await blocker;
  if (!waiting) throw new Error("Proposal writes did not reach the row lock");
  return outcomes;
}

describe("Partnership Integration Tests", () => {
  let partnerUser: any;
  let regularUser: any;
  let eventOwner: any;
  let venueOwner: any;
  let targetEvent: any;
  let targetVenue: any;

  let partnerAuth: AuthenticatedUser;
  let regularAuth: AuthenticatedUser;
  let eventOwnerAuth: AuthenticatedUser;
  let venueOwnerAuth: AuthenticatedUser;

  beforeAll(async () => {
    const runId = Math.random().toString(36).substring(7);

    partnerUser = await prisma.user.create({
      data: {
        email: `partner_${runId}@test.com`,
        username: `partner_${runId}`,
        password: "pw",
        roleType: ["investor", "providerFoxer"],
        name: "Partner",
      },
    });
    regularUser = await prisma.user.create({
      data: {
        email: `citizen_${runId}@test.com`,
        username: `citizen_${runId}`,
        password: "pw",
        roleType: [],
        name: "Citizen",
      },
    });
    eventOwner = await prisma.user.create({
      data: {
        email: `event_owner_${runId}@test.com`,
        username: `event_owner_${runId}`,
        password: "pw",
        roleType: ["eventFoxer"],
        name: "Event Foxer",
      },
    });
    venueOwner = await prisma.user.create({
      data: {
        email: `venue_owner_${runId}@test.com`,
        username: `venue_owner_${runId}`,
        password: "pw",
        roleType: ["venueFoxer"],
        name: "Venue Foxer",
      },
    });

    targetEvent = await prisma.event.create({
      data: {
        name: "Test Event",
        clientId: eventOwner.id,
        organizerId: eventOwner.id,
        description: "Desc",
        eventCategory: "corporate",
        startAt: new Date(),
        endAt: new Date(Date.now() + 3600000),
        guestCount: 100,
        totalAmount: 0,
      },
    });

    targetVenue = await prisma.venue.create({
      data: {
        name: "Test Venue",
        mayorId: venueOwner.id,
        address: "123 Test",
        city: "Test City",
        country: "Test Country",
        description: "Test Venue Desc",
        category: "convention_center",
        capacity: 100,
        price: 1000,
        billingRate: "hourly",
      },
    });

    partnerAuth = {
      userId: partnerUser.id,
      email: partnerUser.email,
      systemRole: "user",
      roleType: ["investor", "providerFoxer"],
    };
    regularAuth = {
      userId: regularUser.id,
      email: regularUser.email,
      systemRole: "user",
      roleType: [],
    };
    eventOwnerAuth = {
      userId: eventOwner.id,
      email: eventOwner.email,
      systemRole: "user",
      roleType: ["eventFoxer"],
    };
    venueOwnerAuth = {
      userId: venueOwner.id,
      email: venueOwner.email,
      systemRole: "user",
      roleType: ["venueFoxer"],
    };
  });

  afterAll(async () => {
    const userIds = [
      partnerUser?.id,
      regularUser?.id,
      eventOwner?.id,
      venueOwner?.id,
    ].filter((id): id is string => Boolean(id));
    const eventIds = targetEvent?.id ? [targetEvent.id] : [];
    const venueIds = targetVenue?.id ? [targetVenue.id] : [];

    await prisma.partnershipProposal.deleteMany({
      where: {
        OR: [
          { partnerId: { in: userIds } },
          { targetEventId: { in: eventIds } },
          { targetVenueId: { in: venueIds } },
        ],
      },
    });
    await prisma.partnerInvestment.deleteMany({
      where: {
        OR: [
          { partnerId: { in: userIds } },
          { targetEventId: { in: eventIds } },
          { targetVenueId: { in: venueIds } },
        ],
      },
    });
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.venue.deleteMany({ where: { id: { in: venueIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  describe("Authorization & Target Validation", () => {
    it("Proposal cannot target both Event and Venue", async () => {
      await expect(
        PartnershipSvc.createProposal(partnerUser.id, {
          targetEventId: targetEvent.id,
          targetVenueId: targetVenue.id,
          partnershipType: PartnershipType.sponsorship,
          title: "Sponsorship",
          description: "Sponsor both",
        }),
      ).rejects.toThrow(
        "A Partnership Proposal must target exactly one Event or Venue.",
      );
    });

    it("Proposal cannot target neither Event nor Venue", async () => {
      await expect(
        PartnershipSvc.createProposal(partnerUser.id, {
          partnershipType: PartnershipType.investment,
          title: "Investment",
          description: "Invest nowhere",
        }),
      ).rejects.toThrow(
        "A Partnership Proposal must target exactly one Event or Venue.",
      );
    });

    it("Partner cannot accept their own proposal", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetEventId: targetEvent.id,
        partnershipType: PartnershipType.sponsorship,
        title: "Sponsorship",
        description: "Sponsor event",
      });

      await expect(
        PartnershipSvc.acceptProposal(proposal.id, partnerAuth),
      ).rejects.toThrow("A Partner cannot accept their own proposal.");
    });

    it("Unauthorized user cannot accept proposal", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetVenueId: targetVenue.id,
        partnershipType: PartnershipType.sponsorship,
        title: "Sponsorship",
        description: "Sponsor venue",
      });

      await expect(
        PartnershipSvc.acceptProposal(proposal.id, regularAuth),
      ).rejects.toThrow(
        "Unauthorized: Only the Venue owner can accept this proposal.",
      );
    });
  });

  describe("Benefits and visibility", () => {
    it("Saves proposed benefits as text", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetVenueId: targetVenue.id,
        partnershipType: PartnershipType.resource_contribution,
        title: "Lighting rig",
        description: "Lend our rig for the season",
        proposedBenefits: "Logo on the stage backdrop",
      });

      expect(proposal.proposedBenefits).toBe("Logo on the stage backdrop");
    });

    it("Lists only the proposals a viewer sent or that target what they own", async () => {
      const toVenue = await PartnershipSvc.createProposal(partnerUser.id, {
        targetVenueId: targetVenue.id,
        partnershipType: PartnershipType.business_partnership,
        title: "Venue partnership",
        description: "Run events together",
      });
      const toEvent = await PartnershipSvc.createProposal(partnerUser.id, {
        targetEventId: targetEvent.id,
        partnershipType: PartnershipType.sponsorship,
        title: "Event sponsorship",
        description: "Sponsor the night",
      });

      const ids = async (viewerId: string) =>
        (await PartnershipSvc.listProposals({}, viewerId)).map((p) => p.id);

      const partnerSees = await ids(partnerUser.id);
      expect(partnerSees).toEqual(
        expect.arrayContaining([toVenue.id, toEvent.id]),
      );

      const venueOwnerSees = await ids(venueOwner.id);
      expect(venueOwnerSees).toContain(toVenue.id);
      expect(venueOwnerSees).not.toContain(toEvent.id);

      const eventOwnerSees = await ids(eventOwner.id);
      expect(eventOwnerSees).toContain(toEvent.id);
      expect(eventOwnerSees).not.toContain(toVenue.id);

      expect(await ids(regularUser.id)).toEqual([]);

      // A filter narrows the viewer's own set; it can't reach someone else's.
      const filtered = await PartnershipSvc.listProposals(
        { partnerId: partnerUser.id },
        regularUser.id,
      );
      expect(filtered).toEqual([]);
    });

    it("A stranger can't open a proposal they aren't party to", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetVenueId: targetVenue.id,
        partnershipType: PartnershipType.investment,
        title: "Private terms",
        description: "Not for everyone",
        proposedAmount: 250000,
      });

      await expect(
        PartnershipSvc.getProposal(proposal.id, regularUser.id),
      ).rejects.toThrow("Proposal not found");
      await expect(
        PartnershipSvc.getProposal(proposal.id, venueOwner.id),
      ).resolves.toMatchObject({ id: proposal.id, canAccept: true });
    });
  });

  describe("Lifecycle", () => {
    it("Pending proposal can be accepted", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetEventId: targetEvent.id,
        partnershipType: PartnershipType.business_partnership,
        title: "Biz Partner",
        description: "Business",
      });

      const accepted = await PartnershipSvc.acceptProposal(
        proposal.id,
        eventOwnerAuth,
      );
      expect(accepted.status).toBe(PartnershipProposalStatus.accepted);
    });

    it("Accepted proposal cannot be accepted again", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetEventId: targetEvent.id,
        partnershipType: PartnershipType.business_partnership,
        title: "Biz Partner 2",
        description: "Business 2",
      });

      await PartnershipSvc.acceptProposal(proposal.id, eventOwnerAuth);

      await expect(
        PartnershipSvc.acceptProposal(proposal.id, eventOwnerAuth),
      ).rejects.toThrow("Cannot accept a proposal that is accepted.");
    });

    it("Pending proposal can be rejected", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetVenueId: targetVenue.id,
        partnershipType: PartnershipType.resource_contribution,
        title: "Resource",
        description: "Resource contribution",
      });

      const rejected = await PartnershipSvc.rejectProposal(
        proposal.id,
        venueOwnerAuth,
      );
      expect(rejected.status).toBe(PartnershipProposalStatus.rejected);

      await expect(
        PartnershipSvc.acceptProposal(proposal.id, venueOwnerAuth),
      ).rejects.toThrow("Cannot accept a proposal that is rejected.");
    });

    it("Pending proposal can be withdrawn by partner", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetEventId: targetEvent.id,
        partnershipType: PartnershipType.investment,
        title: "Investment",
        description: "Investment",
      });

      const withdrawn = await PartnershipSvc.withdrawProposal(
        proposal.id,
        partnerUser.id,
      );
      expect(withdrawn.status).toBe(PartnershipProposalStatus.withdrawn);

      await expect(
        PartnershipSvc.acceptProposal(proposal.id, eventOwnerAuth),
      ).rejects.toThrow("Cannot accept a proposal that is withdrawn.");
    });
  });

  describe("Investment Conversion", () => {
    it("Accepted investment proposal creates PartnerInvestment", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetEventId: targetEvent.id,
        partnershipType: PartnershipType.investment,
        title: "Big Investment",
        description: "Investing 100k",
        proposedAmount: 100000,
      });

      await PartnershipSvc.acceptProposal(proposal.id, eventOwnerAuth);

      const investment = await prisma.partnerInvestment.findFirst({
        where: { title: "Investment: Big Investment" },
      });
      expect(investment).toBeDefined();
      expect(investment?.partnerId).toBe(partnerUser.id);
      expect(Number(investment?.monetaryValue)).toBe(100000);
      expect(investment?.targetEventId).toBe(targetEvent.id);
    });

    // api#537: accepting is the owner's consent, so the share carries over
    // and the investment starts accepted.
    it("Accepted investment proposal carries its revenue share and the owner's consent", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetVenueId: targetVenue.id,
        partnershipType: PartnershipType.investment,
        title: "Shared Venue Upgrade",
        description: "Upgrade for a share",
        proposedAmount: 20000,
        revenueSharePercent: 15,
      });

      await PartnershipSvc.acceptProposal(proposal.id, venueOwnerAuth);

      const investment = await prisma.partnerInvestment.findFirst({
        where: { title: "Investment: Shared Venue Upgrade" },
      });
      expect(investment?.revenueSharePercent).toBe(15);
      expect(investment?.ownerAcceptedAt).toBeInstanceOf(Date);
      expect(investment?.ownerAcceptedById).toBe(venueOwner.id);
    });

    it("only one of two concurrent accepts can transition a proposal", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetEventId: targetEvent.id,
        partnershipType: PartnershipType.resource_contribution,
        title: "Concurrent acceptance",
        description: "Synthetic race test",
      });

      const outcomes = await releaseCompetingProposalWrites(proposal.id, [
        () => PartnershipSvc.acceptProposal(proposal.id, eventOwnerAuth),
        () => PartnershipSvc.acceptProposal(proposal.id, eventOwnerAuth),
      ]);
      const final = await prisma.partnershipProposal.findUniqueOrThrow({
        where: { id: proposal.id },
      });

      expect(
        outcomes.filter((outcome) => outcome.status === "fulfilled"),
      ).toHaveLength(1);
      expect(final.status).toBe(PartnershipProposalStatus.accepted);
    });

    it("accept and withdraw cannot both transition a pending proposal", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetEventId: targetEvent.id,
        partnershipType: PartnershipType.resource_contribution,
        title: "Concurrent withdrawal",
        description: "Synthetic race test",
      });

      const outcomes = await releaseCompetingProposalWrites(proposal.id, [
        () => PartnershipSvc.acceptProposal(proposal.id, eventOwnerAuth),
        () => PartnershipSvc.withdrawProposal(proposal.id, partnerUser.id),
      ]);
      const final = await prisma.partnershipProposal.findUniqueOrThrow({
        where: { id: proposal.id },
      });

      expect(
        outcomes.filter((outcome) => outcome.status === "fulfilled"),
      ).toHaveLength(1);
      expect([
        PartnershipProposalStatus.accepted,
        PartnershipProposalStatus.withdrawn,
      ]).toContain(final.status);
    });

    it("accept and reject cannot both transition a pending proposal", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetEventId: targetEvent.id,
        partnershipType: PartnershipType.resource_contribution,
        title: "Concurrent rejection",
        description: "Synthetic race test",
      });

      const outcomes = await releaseCompetingProposalWrites(proposal.id, [
        () => PartnershipSvc.acceptProposal(proposal.id, eventOwnerAuth),
        () => PartnershipSvc.rejectProposal(proposal.id, eventOwnerAuth),
      ]);
      const final = await prisma.partnershipProposal.findUniqueOrThrow({
        where: { id: proposal.id },
      });

      expect(
        outcomes.filter((outcome) => outcome.status === "fulfilled"),
      ).toHaveLength(1);
      expect([
        PartnershipProposalStatus.accepted,
        PartnershipProposalStatus.rejected,
      ]).toContain(final.status);
    });

    it("Accepted sponsorship does NOT create PartnerInvestment", async () => {
      const proposal = await PartnershipSvc.createProposal(partnerUser.id, {
        targetEventId: targetEvent.id,
        partnershipType: PartnershipType.sponsorship,
        title: "Big Sponsorship",
        description: "Sponsoring 50k",
        proposedAmount: 50000,
      });

      await PartnershipSvc.acceptProposal(proposal.id, eventOwnerAuth);

      const investment = await prisma.partnerInvestment.findFirst({
        where: { title: "Investment: Big Sponsorship" },
      });
      expect(investment).toBeNull();
    });
  });
});
