import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import AccountDeletionSvc, {
  DELETED_USER_NAME,
} from "../src/modules/account-deletion/account-deletion.service";
import BookingDoorSvc from "../src/modules/booking/booking-door.service";
import ReferralSvc from "../src/modules/referral/referral.service";

/**
 * D3 (owner approval, 2026-12-15): once an account is deleted, nobody can
 * reach the person through it. The public profile, passport and personal QR
 * code answer "not found", the referral code takes no new referrals, and
 * the history others depend on (bookings, referrals already made) stays.
 */
describe("deleted accounts are not publicly reachable (D3)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const ids: Record<string, string> = {};
  let oldPersonalCode = "";
  let referralCode = "";

  const mk = (tag: string) =>
    prisma.user.create({
      data: {
        email: `d3_${tag}_${run}@test.com`,
        password: "pw",
        name: `D3 ${tag}`,
        username: `d3_${tag}_${run}`,
        isEmailVerified: true,
      },
    });

  beforeAll(async () => {
    const leaver = await mk("leaver");
    ids.leaver = leaver.id;
    oldPersonalCode = leaver.personalCode;
    ids.friend = (await mk("friend")).id;
    ids.newcomer = (await mk("newcomer")).id;

    await prisma.userProfile.create({
      data: {
        userId: ids.leaver,
        imgId: "d3-avatar",
        phone: "+639170000001",
        address: "1 Test St",
        city: "Makati",
        state: "Metro Manila",
      },
    });
    await prisma.passport.create({ data: { userId: ids.leaver } });

    // A public post of theirs: it stays (others replied to it), but its
    // author card must stop carrying their passport.
    ids.post = (
      await prisma.post.create({
        data: {
          authorId: ids.leaver,
          type: "citizen_experience",
          tab: "community",
          content: "D3 public post",
          visibility: "public",
        },
      })
    ).id;

    // A referral made before the deletion: history that must survive.
    referralCode = await ReferralSvc.getOrCreateCode(ids.leaver);
    await ReferralSvc.apply(ids.friend, referralCode);

    // A past booking of the leaver's own: also history.
    ids.event = (
      await prisma.event.create({
        data: {
          clientId: ids.friend,
          organizerId: ids.friend,
          name: "D3 past event",
          description: "desc",
          eventCategory: "corporate",
          startAt: new Date(Date.now() - 172_800_000),
          endAt: new Date(Date.now() - 86_400_000),
          guestCount: 1,
          totalAmount: 1000,
        },
      })
    ).id;
    ids.booking = (
      await prisma.booking.create({
        data: {
          eventId: ids.event,
          userId: ids.leaver,
          guestCount: 1,
          totalAmount: 1000,
          status: "completed",
          startAt: new Date(Date.now() - 172_800_000),
          endAt: new Date(Date.now() - 86_400_000),
        },
      })
    ).id;
  });

  afterAll(async () => {
    const users = Object.values(ids).filter(Boolean);
    await prisma.post.deleteMany({ where: { id: ids.post } });
    await prisma.booking.deleteMany({ where: { id: ids.booking } });
    await prisma.event.deleteMany({ where: { id: ids.event } });
    await prisma.referral.deleteMany({
      where: { referrerId: { in: users } },
    });
    await prisma.passport.deleteMany({ where: { userId: ids.leaver } });
    await prisma.userProfile.deleteMany({ where: { userId: ids.leaver } });
    await prisma.user.deleteMany({
      where: { id: { in: [ids.leaver, ids.friend, ids.newcomer] } },
    });
  });

  it("is reachable before the deletion", async () => {
    const [profile, byUsername, pub, passport, code] = await Promise.all([
      request(app).get(`/api/v1/users/profile/${ids.leaver}`),
      request(app).get(`/api/v1/users/profile/d3_leaver_${run}`),
      request(app).get(`/api/v1/users/${ids.leaver}/public`),
      request(app).get(`/api/v1/passport/${ids.leaver}`),
      request(app).get(`/api/v1/personal-code/${oldPersonalCode}`),
    ]);
    expect(profile.status).toBe(200);
    expect(byUsername.status).toBe(200);
    expect(pub.status).toBe(200);
    expect(passport.status).toBe(200);
    expect(code.status).toBe(200);

    const post = await request(app).get(`/api/v1/feed/${ids.post}`);
    expect(post.status).toBe(200);
    expect(post.body.data.author.passport).not.toBeNull();
  });

  describe("after the deletion", () => {
    beforeAll(async () => {
      await AccountDeletionSvc.anonymize(ids.leaver);
    });

    it("has no public profile, by id or by the old username", async () => {
      for (const path of [
        `/api/v1/users/profile/${ids.leaver}`,
        `/api/v1/users/${ids.leaver}/public`,
        `/api/v1/users/profile/d3_leaver_${run}`,
      ]) {
        const res = await request(app).get(path);
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain(DELETED_USER_NAME);
      }
    });

    it("has no public passport, stamps or badges", async () => {
      const res = await request(app).get(`/api/v1/passport/${ids.leaver}`);
      expect(res.status).toBe(404);
      expect(res.body.data).toBeUndefined();
    });

    it("keeps its public posts but shows no passport on them", async () => {
      const res = await request(app).get(`/api/v1/feed/${ids.post}`);
      expect(res.status).toBe(200);
      expect(res.body.data.author.name).toBe(DELETED_USER_NAME);
      expect(res.body.data.author.passport).toBeNull();
      expect(res.body.data.author).not.toHaveProperty("deletedAt");

      const list = await request(app).get(
        `/api/v1/feed?authorId=${ids.leaver}`,
      );
      expect(list.status).toBe(200);
      const mine = list.body.data.filter(
        (p: { id: string }) => p.id === ids.post,
      );
      expect(mine).toHaveLength(1);
      expect(mine[0].author.passport).toBeNull();
    });

    it("no longer resolves its personal QR code, old or current", async () => {
      const { personalCode } = await prisma.user.findUniqueOrThrow({
        where: { id: ids.leaver },
        select: { personalCode: true },
      });
      expect(personalCode).not.toBe(oldPersonalCode);
      expect(personalCode).toMatch(/^[a-f0-9]{32}$/);

      for (const code of [oldPersonalCode, personalCode]) {
        const res = await request(app).get(`/api/v1/personal-code/${code}`);
        expect(res.status).toBe(404);
        await expect(
          BookingDoorSvc.checkInByPersonalCode(code, ids.friend),
        ).rejects.toMatchObject({ code: "PERSONAL_CODE_NOT_FOUND" });
      }
    });

    it("takes no new referrals, and keeps the referral already made", async () => {
      await expect(
        ReferralSvc.apply(ids.newcomer, referralCode),
      ).rejects.toMatchObject({ status: 404 });

      const user = await prisma.user.findUniqueOrThrow({
        where: { id: ids.leaver },
        select: { referralCode: true },
      });
      expect(user.referralCode).toBeNull();

      const kept = await prisma.referral.findUniqueOrThrow({
        where: { referredId: ids.friend },
      });
      expect(kept.referrerId).toBe(ids.leaver);
      expect(kept.code).toBe(referralCode);
    });

    it("shows as Deleted User with no photo or profile details", async () => {
      const user = await prisma.user.findUniqueOrThrow({
        where: { id: ids.leaver },
        include: { profile: true },
      });
      expect(user.name).toBe("Deleted User");
      expect(user.imgId).toBeNull();
      expect(user.image).toBeNull();
      expect(user.profile).toMatchObject({
        imgId: null,
        phone: null,
        address: null,
        city: null,
        state: null,
        country: null,
        isPrivate: true,
      });
    });

    it("keeps its booking and passport rows as history", async () => {
      const booking = await prisma.booking.findUniqueOrThrow({
        where: { id: ids.booking },
      });
      expect(booking.userId).toBe(ids.leaver);
      expect(booking.status).toBe("completed");
      expect(
        await prisma.passport.count({ where: { userId: ids.leaver } }),
      ).toBe(1);
    });
  });
});
