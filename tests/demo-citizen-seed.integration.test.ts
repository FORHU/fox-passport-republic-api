import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import { seedDemoCitizen } from "../prisma/seeder/demo-citizen-data";

/** The demo citizen seed fills what a lived-in account has, once (api#892). */
describe("demo citizen seed", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const email = (k: string) => `demo-${k}-${run}@test.com`;
  const ids: Record<string, string> = {};
  const venues: string[] = [];

  const user = async (k: string) => {
    ids[k] = (
      await prisma.user.create({
        data: {
          email: email(k),
          username: `demo_${k}_${run}`,
          password: "pw",
          name: k,
        },
      })
    ).id;
  };

  const opts = () => ({
    email: email("me"),
    foxerEmails: [email("f1"), email("f2"), email("f3")],
    followerEmails: [email("g1"), email("g2")],
  });

  beforeAll(async () => {
    for (const k of ["me", "f1", "f2", "f3", "g1", "g2"]) await user(k);
    for (let i = 0; i < 6; i++) {
      venues.push(
        (
          await prisma.venue.create({
            data: {
              mayorId: ids.f1,
              category: "indoor",
              name: `Demo Hall ${run} ${i}`,
              description: "A hall",
              capacity: 100,
              price: 1000,
              billingRate: "daily",
              address: "1 Rizal Avenue",
              city: "Manila",
              country: "Philippines",
              status: "available",
              isSeed: true,
            },
          })
        ).id,
      );
    }
  });

  afterAll(async () => {
    const all = Object.values(ids);
    await prisma.review.deleteMany({
      where: { id: { startsWith: "seed-demo-" }, userId: { in: all } },
    });
    await prisma.conversation.deleteMany({
      where: { OR: [{ userAId: { in: all } }, { userBId: { in: all } }] },
    });
    await prisma.place.deleteMany({ where: { creatorId: { in: all } } });
    await prisma.venue.deleteMany({ where: { id: { in: venues } } });
    await prisma.user.deleteMany({ where: { id: { in: all } } });
  });

  it("follows, saves, places, chats and reviews", async () => {
    const done = await seedDemoCitizen(prisma, opts());
    expect(done.chats).toBe(3);

    expect(await prisma.follow.count({ where: { followerId: ids.me } })).toBe(
      3,
    );
    expect(await prisma.follow.count({ where: { followingId: ids.me } })).toBe(
      4,
    );
    expect(await prisma.favorite.count({ where: { userId: ids.me } })).toBe(6);
    expect(await prisma.place.count({ where: { creatorId: ids.me } })).toBe(2);

    const convs = await prisma.conversation.findMany({
      where: { OR: [{ userAId: ids.me }, { userBId: ids.me }] },
      include: { messages: { orderBy: { createdAt: "asc" } } },
    });
    expect(convs).toHaveLength(3);
    for (const c of convs) {
      expect(c.messages.length).toBeGreaterThanOrEqual(3);
      // The last line is the newest, and lastMessageAt follows it.
      expect(c.lastMessageAt?.getTime()).toBe(
        c.messages[c.messages.length - 1].createdAt.getTime(),
      );
    }
    // One chat ends on an unread line from the Foxer, so Messages shows a badge.
    const unread = await prisma.message.count({
      where: {
        id: { startsWith: "seed-demo-msg-" },
        readAt: null,
        senderId: { not: ids.me },
        conversationId: { in: convs.map((c) => c.id) },
      },
    });
    expect(unread).toBe(1);

    const reviews = await prisma.review.findMany({
      where: {
        id: { startsWith: "seed-demo-review-" },
        userId: { in: Object.values(ids) },
      },
    });
    expect(reviews.length).toBeGreaterThanOrEqual(5);
    for (const r of reviews) {
      expect(r.entityType).toBe("venue");
      expect(r.userId).not.toBe(ids.me);
      expect(r.comment).toBeTruthy();
    }
  });

  it("is the same when run again", async () => {
    const count = async () => ({
      follows: await prisma.follow.count({
        where: { OR: [{ followerId: ids.me }, { followingId: ids.me }] },
      }),
      favorites: await prisma.favorite.count({ where: { userId: ids.me } }),
      places: await prisma.place.count({ where: { creatorId: ids.me } }),
      messages: await prisma.message.count({
        where: {
          conversation: { OR: [{ userAId: ids.me }, { userBId: ids.me }] },
        },
      }),
      reviews: await prisma.review.count({
        where: {
          id: { startsWith: "seed-demo-review-" },
          userId: { in: Object.values(ids) },
        },
      }),
    });
    await seedDemoCitizen(prisma, opts());
    const first = await count();
    await seedDemoCitizen(prisma, opts());
    expect(await count()).toEqual(first);
  });

  it("names nothing it can't find", async () => {
    await expect(
      seedDemoCitizen(prisma, { email: `nobody-${run}@test.com` }),
    ).rejects.toThrow(/No account/);
  });
});
