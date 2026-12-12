import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { prisma } from "../src/utils/prisma";

/**
 * api#684, owner decision 2b (2026-12-12): deleting an account anonymises
 * it. A user with a booking used to fail with P2003 and keep every session;
 * now the person goes and the history other people depend on stays.
 */

const sent = vi.hoisted(() => {
  // Both buckets configured, so a document is removed from each.
  process.env.AWS_S3_BUCKET = "test-public-media";
  process.env.AWS_S3_PRIVATE_BUCKET = "test-private-documents";
  return [] as { Bucket?: string; Key?: string }[];
});
vi.mock("@aws-sdk/client-s3", async (orig) => {
  const real = await orig<typeof import("@aws-sdk/client-s3")>();
  return {
    ...real,
    S3Client: class {
      middlewareStack = { add: vi.fn(), addRelativeTo: vi.fn() };
      send = vi.fn(
        async (cmd: { input: { Bucket?: string; Key?: string } }) => {
          sent.push(cmd.input);
          return {};
        },
      );
    },
  };
});

const AccountDeletionSvc = (
  await import("../src/modules/account-deletion/account-deletion.service")
).default;
const { deletedEmail } =
  await import("../src/modules/account-deletion/account-deletion.service");

describe("AccountDeletionSvc.anonymize (api#684)", () => {
  const runId = Math.random().toString(36).substring(7);
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const mk = (tag: string) =>
      prisma.user.create({
        data: {
          email: `anon_${tag}_${runId}@test.com`,
          password: "pw",
          name: `Anon ${tag}`,
          username: `anon_${tag}_${runId}`,
          phone: "+639170000000",
          bio: "about me",
          city: "Manila",
        },
      });
    ids.user = (await mk("leaver")).id;
    ids.friend = (await mk("friend")).id;

    ids.event = (
      await prisma.event.create({
        data: {
          clientId: ids.friend,
          organizerId: ids.friend,
          name: "Friend's event",
          description: "desc",
          eventCategory: "corporate",
          startAt: new Date(),
          endAt: new Date(),
          guestCount: 2,
          totalAmount: 1000,
        },
      })
    ).id;
    // The kind of row that made deletion fail with P2003.
    ids.booking = (
      await prisma.booking.create({
        data: {
          eventId: ids.event,
          userId: ids.user,
          guestCount: 1,
          totalAmount: 1000,
          status: "confirmed",
          startAt: new Date(),
          endAt: new Date(),
        },
      })
    ).id;
    await prisma.session.create({
      data: {
        id: `sess_${runId}`,
        token: `tok_${runId}`,
        userId: ids.user,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    await prisma.account.create({
      data: {
        id: `acct_${runId}`,
        accountId: ids.user,
        providerId: "credential",
        userId: ids.user,
        password: "hash",
      },
    });
    ids.file = (
      await prisma.file.create({
        data: {
          url: "",
          isPrivate: true,
          storageKey: `private/${runId}/id-card.jpg`,
          name: "id-card.jpg",
          type: "image/jpeg",
          uploadedBy: ids.user,
        },
      })
    ).id;
    await prisma.follow.create({
      data: { followerId: ids.friend, followingId: ids.user },
    });
    await prisma.favorite.create({
      data: { userId: ids.user, entityId: ids.event, entityType: "event" },
    });
    ids.asset = (
      await prisma.asset.create({
        data: {
          ownerId: ids.user,
          category: "equipment",
          name: `Leaver's speaker ${runId}`,
          description: "desc",
          quantity: 1,
          price: 500,
          billingRate: "daily",
          status: "available",
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.favorite.deleteMany({ where: { userId: ids.user } });
    await prisma.follow.deleteMany({
      where: { OR: [{ followerId: ids.user }, { followingId: ids.user }] },
    });
    await prisma.asset.deleteMany({ where: { id: ids.asset } });
    await prisma.file.deleteMany({ where: { id: ids.file } });
    await prisma.booking.deleteMany({ where: { id: ids.booking } });
    await prisma.event.deleteMany({ where: { id: ids.event } });
    await prisma.session.deleteMany({ where: { userId: ids.user } });
    await prisma.account.deleteMany({ where: { userId: ids.user } });
    await prisma.user.deleteMany({
      where: { id: { in: [ids.user, ids.friend] } },
    });
  });

  it("anonymises a user with a booking instead of failing", async () => {
    const result = await AccountDeletionSvc.anonymize(ids.user);

    expect(result.sessionsRevoked).toBe(1);
    expect(result.documentsRemoved).toBe(1);
    expect(result.listingsArchived).toBe(1);

    const user = await prisma.user.findUniqueOrThrow({
      where: { id: ids.user },
      omit: { password: false },
    });
    expect(user.email).toBe(deletedEmail(ids.user));
    expect(user.name).toBe("Deleted user");
    expect(user.username).toBeNull();
    expect(user.phone).toBeNull();
    expect(user.bio).toBeNull();
    expect(user.city).toBeNull();
    expect(user.password).toBeNull();
    expect(user.roleType).toEqual([]);
    expect(user.deletedAt).toBeInstanceOf(Date);
  });

  it("keeps the booking and the other user's records", async () => {
    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: ids.booking },
    });
    expect(booking.userId).toBe(ids.user);
    expect(booking.status).toBe("confirmed");
    expect(
      await prisma.user.findUnique({ where: { id: ids.friend } }),
    ).not.toBeNull();
    expect(
      await prisma.event.findUnique({ where: { id: ids.event } }),
    ).not.toBeNull();
  });

  it("removes every way to sign in", async () => {
    expect(await prisma.session.count({ where: { userId: ids.user } })).toBe(0);
    expect(await prisma.account.count({ where: { userId: ids.user } })).toBe(0);
  });

  it("removes the private document from storage and its key from the row", async () => {
    const file = await prisma.file.findUniqueOrThrow({
      where: { id: ids.file },
    });
    expect(file.storageKey).toBeNull();
    expect(file.deletedAt).toBeInstanceOf(Date);
    const removed = sent.filter(
      (c) => c.Key === `private/${runId}/id-card.jpg`,
    );
    expect(removed.map((c) => c.Bucket).sort()).toEqual([
      "test-private-documents",
      "test-public-media",
    ]);
  });

  it("drops follows and favourites and archives their listings", async () => {
    expect(
      await prisma.follow.count({ where: { followingId: ids.user } }),
    ).toBe(0);
    expect(await prisma.favorite.count({ where: { userId: ids.user } })).toBe(
      0,
    );
    const asset = await prisma.asset.findUniqueOrThrow({
      where: { id: ids.asset },
    });
    expect(asset.status).toBe("archived");
  });

  it("is idempotent", async () => {
    const before = await prisma.user.findUniqueOrThrow({
      where: { id: ids.user },
    });
    const again = await AccountDeletionSvc.anonymize(ids.user);
    expect(again.sessionsRevoked).toBe(0);
    expect(again.documentsRemoved).toBe(0);
    const after = await prisma.user.findUniqueOrThrow({
      where: { id: ids.user },
    });
    expect(after.deletedAt?.getTime()).toBe(before.deletedAt?.getTime());
  });
});
