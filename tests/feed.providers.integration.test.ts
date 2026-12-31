import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import FeedService from "../src/modules/feed/feed.service";

/**
 * api#871: Home shows, among a category's reels, the Foxers in it who have a
 * listing but no reel yet.
 */
describe("Foxers with a listing and no reel", () => {
  const runId = Math.random().toString(36).substring(7);
  const ids: Record<string, string> = {};
  const listings: Record<string, string> = {};

  const user = async (key: string, provider = true, extra = {}) => {
    const u = await prisma.user.create({
      data: {
        email: `${key}_${runId}@test.com`,
        username: `${key}_${runId}`,
        password: "pw",
        roleType: provider ? ["providerFoxer"] : [],
        name: `${key} ${runId}`,
        city: "Makati",
        image: `https://example.com/${key}.jpg`,
        ...extra,
      },
    });
    ids[key] = u.id;
  };

  const service = async (key: string, category = "photography") => {
    const s = await prisma.service.create({
      data: {
        ownerId: ids[key],
        category: category as never,
        name: `${category} by ${key} ${runId}`,
        description: "desc",
        price: 100,
        billingRate: "hourly",
        status: "available",
        city: "Taguig",
      },
    });
    listings[key] = s.id;
    return s;
  };

  const post = (authorId: string, mediaUrls: string[], extra = {}) =>
    prisma.post.create({
      data: {
        authorId,
        type: "citizen_experience",
        tab: "community",
        content: `post ${runId}`,
        mediaUrls,
        ...extra,
      },
    });

  beforeAll(async () => {
    await user("pro");
    const shoot = await service("pro");
    await prisma.file.create({
      data: {
        url: `https://example.com/shoot-${runId}.jpg`,
        name: "shoot.jpg",
        type: "image/jpeg",
        serviceId: shoot.id,
      },
    });

    await user("withReel");
    await service("withReel");
    await post(ids.withReel, ["https://cdn.example.com/a.mp4?sig=1"]);

    await user("photoPostsOnly");
    await service("photoPostsOnly");
    await post(ids.photoPostsOnly, ["https://cdn.example.com/a.jpg"]);

    await user("archivedReel");
    await service("archivedReel");
    await post(ids.archivedReel, ["https://cdn.example.com/b.mov"], {
      isArchived: true,
    });

    await user("notProvider", false);
    await service("notProvider");

    await user("gone", true, { deletedAt: new Date() });
    await service("gone");

    await user("lights");
    const asset = await prisma.asset.create({
      data: {
        ownerId: ids.lights,
        category: "lighting",
        name: `Par cans ${runId}`,
        description: "desc",
        quantity: 4,
        price: 500,
        billingRate: "daily",
        status: "available",
      },
    });
    listings.lights = asset.id;

    await user("mayor", false);
    const venue = await prisma.venue.create({
      data: {
        mayorId: ids.mayor,
        category: "indoor",
        name: `Hall ${runId}`,
        description: "A hall",
        capacity: 100,
        price: 1000,
        billingRate: "daily",
        address: "1 Test Street",
        city: "Manila",
        country: "Philippines",
        status: "available",
      },
    });
    listings.mayor = venue.id;
  });

  afterAll(async () => {
    const users = Object.values(ids);
    await prisma.post.deleteMany({ where: { authorId: { in: users } } });
    await prisma.file.deleteMany({
      where: { service: { ownerId: { in: users } } },
    });
    await prisma.service.deleteMany({ where: { ownerId: { in: users } } });
    await prisma.asset.deleteMany({ where: { ownerId: { in: users } } });
    await prisma.venue.deleteMany({ where: { mayorId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  /** Every page, ours only, in order. */
  const cards = async (categories?: string[], limit = 50) => {
    const ours = new Set(Object.values(ids));
    const found = [];
    let cursor: string | undefined;
    do {
      const page = await FeedService.getProvidersWithoutReels({
        categories,
        limit,
        cursor,
      });
      found.push(...page.items.filter((c) => ours.has(c.foxer.id)));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return found;
  };
  const who = (list: { foxer: { id: string } }[]) =>
    list.map((c) => c.foxer.id).sort();

  it("lists the category's Foxers who have posted no video", async () => {
    expect(who(await cards(["photography"]))).toEqual(
      [ids.pro, ids.photoPostsOnly, ids.archivedReel].sort(),
    );
  });

  it("gives the listing, its photo and where it is", async () => {
    const [card] = (await cards(["photography"])).filter(
      (c) => c.foxer.id === ids.pro,
    );
    expect(card).toEqual({
      foxer: {
        id: ids.pro,
        name: `pro ${runId}`,
        image: "https://example.com/pro.jpg",
        city: "Makati",
      },
      listing: {
        kind: "service",
        id: listings.pro,
        name: `photography by pro ${runId}`,
        category: "photography",
        city: "Taguig",
        price: "100",
        billingRate: "hourly",
        imageUrl: `https://example.com/shoot-${runId}.jpg`,
      },
    });
  });

  it("leaves the listing photo empty when there is none", async () => {
    const [card] = (await cards(["photography"])).filter(
      (c) => c.foxer.id === ids.photoPostsOnly,
    );
    expect(card.listing.imageUrl).toBeNull();
    expect(card.foxer.image).toBe("https://example.com/photoPostsOnly.jpg");
  });

  it("keeps each category to its own Foxers", async () => {
    const lights = await cards(["lighting"]);
    expect(who(lights)).toEqual([ids.lights]);
    expect(lights[0].listing).toMatchObject({
      kind: "asset",
      category: "lighting",
    });
    const venues = await cards(["venues"]);
    expect(who(venues)).toEqual([ids.mayor]);
    expect(venues[0].listing).toMatchObject({
      kind: "venue",
      id: listings.mayor,
      category: "venues",
    });
  });

  it("covers every category without one", async () => {
    expect(who(await cards())).toEqual(
      [
        ids.pro,
        ids.photoPostsOnly,
        ids.archivedReel,
        ids.lights,
        ids.mayor,
      ].sort(),
    );
  });

  it("pages without repeats", async () => {
    const paged = await cards(undefined, 1);
    expect(who(paged)).toEqual(who(await cards()));
    expect(new Set(who(paged)).size).toBe(paged.length);
  });

  it("knows no Foxer in a category nobody lists in", async () => {
    expect(await cards(["bridal_cars"])).toEqual([]);
  });
});
