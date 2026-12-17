import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import AccountDeletionSvc, {
  DELETED_USER_NAME,
} from "../src/modules/account-deletion/account-deletion.service";
import { REFERRAL_VOID_ACCOUNT_DELETED } from "../src/modules/referral/referral.repository";

/**
 * api#794 (D3 follow-up, owner 2026-12-15). When an account is deleted:
 * - its pending referrals that can no longer be earned are void, on either
 *   side; an earned one (the friend's first paid booking attended) stands,
 *   and rewarded, void and other people's referrals are left alone;
 * - its author cards say `isDeleted`, so apps stop linking to the profile;
 * - its achievements and Foxer score answer 404.
 */
describe("account deletion follow-ups (api#794)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const ids: Record<string, string> = {};
  const referralIds: Record<string, string> = {};
  const eventIds: string[] = [];

  const mk = async (tag: string) => {
    ids[tag] = (
      await prisma.user.create({
        data: {
          email: `r794_${tag}_${run}@test.com`,
          name: `R794 ${tag}`,
          username: `r794_${tag}_${run}`,
          isEmailVerified: true,
        },
      })
    ).id;
  };

  const refer = async (tag: string, referrer: string, referred: string) => {
    referralIds[tag] = (
      await prisma.referral.create({
        data: {
          referrerId: ids[referrer],
          referredId: ids[referred],
          code: `R794${tag}`.slice(0, 8).toUpperCase(),
        },
      })
    ).id;
  };

  /** A paid booking of `who`'s, attended (checked in) or not. */
  const book = async (who: string, checkedIn: boolean, createdAt?: Date) => {
    const event = await prisma.event.create({
      data: {
        clientId: ids[who],
        organizerId: ids[who],
        name: "R794 event",
        description: "desc",
        eventCategory: "corporate",
        startAt: new Date(Date.now() - 172_800_000),
        endAt: new Date(Date.now() - 86_400_000),
        guestCount: 1,
        totalAmount: 1000,
      },
    });
    eventIds.push(event.id);
    await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: ids[who],
        guestCount: 1,
        totalAmount: 1000,
        status: "completed",
        checkedIn,
        ...(createdAt ? { createdAt } : {}),
        startAt: new Date(Date.now() - 172_800_000),
        endAt: new Date(Date.now() - 86_400_000),
      },
    });
  };

  beforeAll(async () => {
    for (const tag of [
      "leaver",
      "unearned",
      "booked",
      "earned",
      "rewarded",
      "sponsor",
      "stranger",
      "strangerFriend",
      "reader",
    ]) {
      await mk(tag);
    }
    // The leaver as referrer.
    await refer("unearned", "leaver", "unearned");
    await refer("booked", "leaver", "booked");
    const firstBookedAt = new Date(Date.now() - 10_000);
    await book("booked", false, firstBookedAt);
    // A later attended booking does not earn a referral whose first paid
    // booking wasn't attended.
    await book("booked", true, new Date(firstBookedAt.getTime() + 5_000));
    await refer("earned", "leaver", "earned"); // attended: earned
    await book("earned", true);
    await refer("rewarded", "leaver", "rewarded");
    await prisma.referral.update({
      where: { id: referralIds.rewarded },
      data: { status: "rewarded" },
    });
    // The leaver as the friend: the sponsor's reward can't be earned now.
    await refer("asFriend", "sponsor", "leaver");
    // Two other people: nothing to do with the deletion.
    await refer("stranger", "stranger", "strangerFriend");

    ids.post = (
      await prisma.post.create({
        data: {
          authorId: ids.leaver,
          type: "citizen_experience",
          tab: "community",
          content: "R794 post",
          visibility: "public",
        },
      })
    ).id;
    await prisma.postComment.create({
      data: { postId: ids.post, authorId: ids.leaver, content: "R794 mine" },
    });
    await prisma.postComment.create({
      data: { postId: ids.post, authorId: ids.reader, content: "R794 theirs" },
    });
    await prisma.post.update({
      where: { id: ids.post },
      data: { commentsCount: 2 },
    });
  });

  afterAll(async () => {
    const users = Object.values(ids);
    await prisma.postComment.deleteMany({ where: { postId: ids.post } });
    await prisma.post.deleteMany({ where: { id: ids.post } });
    await prisma.booking.deleteMany({ where: { eventId: { in: eventIds } } });
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.referral.deleteMany({
      where: { id: { in: Object.values(referralIds) } },
    });
    await prisma.auditLog.deleteMany({ where: { targetId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("before the deletion: author cards say isDeleted false, and achievements answer", async () => {
    const post = await request(app).get(`/api/v1/feed/${ids.post}`);
    expect(post.status).toBe(200);
    expect(post.body.data.author.isDeleted).toBe(false);
    const achievements = await request(app).get(
      `/api/v1/achievements/user/${ids.leaver}`,
    );
    expect(achievements.status).toBe(200);
  });

  describe("after the deletion", () => {
    let voided = 0;
    beforeAll(async () => {
      voided = (await AccountDeletionSvc.anonymize(ids.leaver)).referralsVoided;
    });

    it("voids referrals whose first paid booking was not attended", async () => {
      const status = async (tag: string) =>
        prisma.referral.findUniqueOrThrow({
          where: { id: referralIds[tag] },
          select: { status: true, voidReason: true },
        });
      const voidedRow = {
        status: "void",
        voidReason: REFERRAL_VOID_ACCOUNT_DELETED,
      };
      expect(await status("unearned")).toEqual(voidedRow);
      expect(await status("booked")).toEqual(voidedRow);
      expect(await status("asFriend")).toEqual(voidedRow);
      expect(voided).toBe(3);
    });

    it("keeps an earned referral, a rewarded one and other people's", async () => {
      const status = async (tag: string) =>
        (
          await prisma.referral.findUniqueOrThrow({
            where: { id: referralIds[tag] },
            select: { status: true },
          })
        ).status;
      expect(await status("earned")).toBe("pending");
      expect(await status("rewarded")).toBe("rewarded");
      expect(await status("stranger")).toBe("pending");
    });

    it("changes nothing more when the deletion runs again", async () => {
      const again = await AccountDeletionSvc.anonymize(ids.leaver);
      expect(again.referralsVoided).toBe(0);
    });

    it("marks its author cards isDeleted, and only its own", async () => {
      const post = await request(app).get(`/api/v1/feed/${ids.post}`);
      expect(post.status).toBe(200);
      expect(post.body.data.author).toMatchObject({
        name: DELETED_USER_NAME,
        isDeleted: true,
        passport: null,
      });
      expect(post.body.data.author).not.toHaveProperty("deletedAt");

      const comments = await request(app).get(
        `/api/v1/feed/${ids.post}/comments`,
      );
      expect(comments.status).toBe(200);
      const authors = (
        comments.body.data as { author: { id: string; isDeleted: boolean } }[]
      ).map((c) => c.author);
      expect(authors).toHaveLength(2);
      for (const author of authors) {
        expect(author).not.toHaveProperty("deletedAt");
        expect(author.isDeleted).toBe(author.id === ids.leaver);
      }
    });

    it("answers 404 for its achievements and Foxer score", async () => {
      const [achievements, score] = await Promise.all([
        request(app).get(`/api/v1/achievements/user/${ids.leaver}`),
        request(app).get(`/api/v1/foxer-score/${ids.leaver}`),
      ]);
      expect(achievements.status).toBe(404);
      expect(score.status).toBe(404);
      // Someone else's still answer.
      const other = await request(app).get(
        `/api/v1/achievements/user/${ids.reader}`,
      );
      expect(other.status).toBe(200);
    });
  });
});
