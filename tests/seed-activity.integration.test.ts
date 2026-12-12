import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import SeedRepo from "../src/modules/seed/seed.repository";
import RewardService from "../src/modules/reward/reward.service";
import PassportSvc from "../src/modules/passport/passport.service";
import MilestoneRepo from "../src/modules/milestone/milestone.repository";
import LeaderboardRepo from "../src/modules/leaderboard/leaderboard.repository";
import { withSeedMarker } from "../prisma/seeder/seed-marker";
import { findCandidates } from "../prisma/seeder/mark-seed-users";

/** Seeded activity never earns rewards or moves metrics (api#524). */
describe("seeded activity", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const DAY = 86_400_000;
  const startAt = new Date(Date.now() - 2 * DAY);
  const endAt = new Date(startAt.getTime() + DAY / 4);
  const users: string[] = [];
  let host = "";
  let realGuest = "";
  let seedGuest = "";
  let venue = "";

  const makeUser = async (name: string, over: object = {}) => {
    const id = (
      await prisma.user.create({
        data: {
          email: `seedact-${name}-${run}@test.com`,
          username: `seedact_${name}_${run}`,
          password: "pw",
          name,
          ...over,
        },
      })
    ).id;
    users.push(id);
    return id;
  };

  const makeEvent = async (over: object = {}) => {
    const eventId = (
      await prisma.event.create({
        data: {
          clientId: host,
          organizerId: host,
          name: "Seed night",
          description: "A night",
          eventCategory: "social",
          startAt,
          endAt,
          guestCount: 4,
          totalAmount: 1000,
          ...over,
        },
      })
    ).id;
    await prisma.eventVenueTransaction.create({
      data: {
        eventId,
        venueId: venue,
        providerId: host,
        agreedPrice: 1000,
        status: "approved",
      },
    });
    return eventId;
  };

  const makeBooking = async (
    eventId: string,
    userId: string,
    over: object = {},
  ) =>
    (
      await prisma.booking.create({
        data: {
          eventId,
          userId,
          guestCount: 1,
          totalAmount: 500,
          status: "completed",
          checkedIn: true,
          startAt,
          endAt,
          ticketCode: `SEED-${Math.random().toString(36).slice(2, 10)}`,
          ...over,
        },
      })
    ).id;

  const stampOf = (bookingId: string) =>
    prisma.passportStamp.findFirst({ where: { bookingId, forGuest: false } });

  beforeAll(async () => {
    host = await makeUser("host");
    realGuest = await makeUser("real");
    seedGuest = await makeUser("seeded", { isSeed: true });
    venue = (
      await prisma.venue.create({
        data: {
          mayorId: host,
          category: "indoor",
          name: `Seed Hall ${run}`,
          description: "A hall",
          capacity: 100,
          price: 1000,
          billingRate: "daily",
          address: "1 Test Street",
          city: "Manila",
          country: "Philippines",
          status: "available",
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.rewardLifecycle.deleteMany({
      where: { userId: { in: users } },
    });
    await prisma.rewardEvent.deleteMany({ where: { userId: { in: users } } });
    await prisma.passportStamp.deleteMany({
      where: { booking: { userId: { in: users } } },
    });
    await prisma.eventVenueTransaction.deleteMany({
      where: { providerId: host },
    });
    await prisma.booking.deleteMany({ where: { userId: { in: users } } });
    await prisma.event.deleteMany({ where: { organizerId: host } });
    await prisma.venue.deleteMany({ where: { mayorId: host } });
    await prisma.userBadge.deleteMany({
      where: { passport: { userId: { in: users } } },
    });
    await prisma.passport.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  describe("the shared check", () => {
    it("is real for a real Citizen, even on a seeded event", async () => {
      const eventId = await makeEvent({ isSeed: true });
      const bookingId = await makeBooking(eventId, realGuest);
      expect(
        await SeedRepo.isRealActivity({ userId: realGuest, bookingId }),
      ).toBe(true);
    });

    it("is not real for a seeded account or its bookings", async () => {
      const eventId = await makeEvent();
      const bookingId = await makeBooking(eventId, seedGuest);
      expect(await SeedRepo.isRealActivity({ userId: seedGuest })).toBe(false);
      expect(await SeedRepo.isRealActivity({ bookingId })).toBe(false);
    });

    it("is not real for a seeded booking by a real Citizen", async () => {
      const eventId = await makeEvent();
      const bookingId = await makeBooking(eventId, realGuest, {
        isSeed: true,
      });
      expect(await SeedRepo.isRealActivity({ bookingId })).toBe(false);
    });
  });

  it("pays a seeded account no Tokens and records nothing", async () => {
    const result = await RewardService.grant({
      userId: seedGuest,
      action: "complete_profile",
      refType: "user",
      refId: seedGuest,
      coinsOverride: 50,
    });
    expect(result.coinsAwarded).toBe(0);
    expect(
      await prisma.rewardEvent.count({ where: { userId: seedGuest } }),
    ).toBe(0);
  });

  it("pays no Tokens for a seeded booking by a real Citizen", async () => {
    const eventId = await makeEvent();
    const bookingId = await makeBooking(eventId, realGuest, { isSeed: true });
    const result = await RewardService.grant({
      userId: realGuest,
      action: "attend_event",
      refType: "booking",
      refId: bookingId,
      coinsOverride: 20,
      bookingFeeAmount: 100,
    });
    expect(result.coinsAwarded).toBe(0);
    expect(
      await prisma.rewardEvent.count({ where: { refId: bookingId } }),
    ).toBe(0);
  });

  it("gives a seeded account no stamp, and a real one its stamp", async () => {
    const eventId = await makeEvent();
    const seeded = await makeBooking(eventId, seedGuest);
    const real = await makeBooking(eventId, realGuest);
    await PassportSvc.issueStamp(seeded);
    await PassportSvc.issueStamp(real);
    expect(await stampOf(seeded)).toBeNull();
    expect((await stampOf(real))?.eventId).toBe(eventId);
  });

  it("awards a seeded account no badge", async () => {
    const badge = await prisma.badge.findFirst({ select: { name: true } });
    if (!badge) return; // no badges seeded in this database
    await PassportSvc.awardBadgeByName(seedGuest, badge.name);
    expect(
      await prisma.userBadge.count({
        where: { passport: { userId: seedGuest } },
      }),
    ).toBe(0);
  });

  it("never counts toward milestones, though the seeded stamp is kept", async () => {
    // A stamp a seeder wrote, on a seeded booking: shown, never counted.
    const eventId = await makeEvent();
    const bookingId = await makeBooking(eventId, realGuest, { isSeed: true });
    const passport = await PassportSvc.getOrCreate(realGuest);
    const before = await MilestoneRepo.getCounters(realGuest);
    await prisma.passportStamp.create({
      data: {
        passportId: passport.id,
        bookingId,
        eventId,
        eventName: "Seeded",
        eventDate: startAt,
        venueId: venue,
        locationType: "venue",
        locationName: "Seed Hall",
        locationCity: "Davao",
        xpEarned: 0,
      },
    });
    const after = await MilestoneRepo.getCounters(realGuest);

    expect(after).toEqual(before);
    expect(await stampOf(bookingId)).not.toBeNull();
    expect(
      (await MilestoneRepo.listPaidBookings(realGuest)).map((b) => b.id),
    ).not.toContain(bookingId);
  });

  it("leaves seeded accounts off the leaderboard", async () => {
    const real = await makeUser("realfoxer", {
      roleType: ["eventFoxer"],
      city: `Seedtown ${run}`,
    });
    const seeded = await makeUser("seedfoxer", {
      roleType: ["eventFoxer"],
      city: `Seedtown ${run}`,
      isSeed: true,
    });
    const ranked = (
      await LeaderboardRepo.getFoxersForRanking("eventFoxer", `Seedtown ${run}`)
    ).map((u) => u.id);
    expect(ranked).toContain(real);
    expect(ranked).not.toContain(seeded);
  });

  describe("the seeders", () => {
    it("mark what they create, upserts included", async () => {
      const seeding = withSeedMarker(prisma as unknown as PrismaClient);
      const created = await seeding.user.create({
        data: {
          email: `seedact-made-${run}@test.com`,
          username: `seedact_made_${run}`,
          password: "pw",
          name: "Made",
        },
      });
      users.push(created.id);
      const upserted = await seeding.user.upsert({
        where: { id: realGuest },
        create: {
          email: "never@test.com",
          username: `never_${run}`,
          password: "pw",
          name: "Never",
        },
        update: {},
      });

      expect(created.isSeed).toBe(true);
      expect(upserted.isSeed).toBe(true);
      // The app's own client marks nothing.
      await prisma.user.update({
        where: { id: realGuest },
        data: { isSeed: false },
      });
      expect(
        (await prisma.user.findUnique({ where: { id: realGuest } }))?.isSeed,
      ).toBe(false);
    });
  });

  describe("marking existing seeded accounts", () => {
    it("finds unmarked accounts on seeded domains, with their app bookings", async () => {
      const domainUser = await makeUser("domain", {
        email: `seedact-${run}@example.com`,
        username: `seedact_domain_${run}`,
      });
      const eventId = await makeEvent();
      await makeBooking(eventId, domainUser);

      const found = await findCandidates(
        prisma as unknown as Prisma.TransactionClient,
      );
      const mine = found.find((c) => c.id === domainUser);
      expect(mine).toMatchObject({ appBookings: 1 });
      expect(found.map((c) => c.id)).not.toContain(realGuest);
    });
  });
});
