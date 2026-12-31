import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import FeedService from "../src/modules/feed/feed.service";
import { categoryWhere } from "../src/modules/feed/feed.repository";
import { parseFeedCategories } from "../src/modules/feed/feed.controller";

/**
 * api#871: Home's category row narrows the feed to the reels of the Foxers in
 * a category: posts by someone with a live listing in it, or about one.
 */
describe("feed narrowed by Provider category", () => {
  const runId = Math.random().toString(36).substring(7);
  const ids: Record<string, string> = {};
  const posts: Record<string, string> = {};

  const user = async (key: string) => {
    const u = await prisma.user.create({
      data: {
        email: `${key}_${runId}@test.com`,
        username: `${key}_${runId}`,
        password: "pw",
        roleType: [],
        name: key,
      },
    });
    ids[key] = u.id;
  };

  const post = async (key: string, authorId: string, extra = {}) => {
    const p = await prisma.post.create({
      data: {
        authorId,
        type: "citizen_experience",
        tab: "community",
        content: `${key} ${runId}`,
        ...extra,
      },
    });
    posts[key] = p.id;
  };

  const service = (ownerId: string, category: string, status = "available") =>
    prisma.service.create({
      data: {
        ownerId,
        category: category as never,
        name: `${category} ${runId}`,
        description: "desc",
        price: 100,
        billingRate: "hourly",
        status: status as never,
      },
    });

  beforeAll(async () => {
    for (const key of ["photographer", "lights", "drafty", "citizen", "both"]) {
      await user(key);
    }
    const shoot = await service(ids.photographer, "photography");
    await service(ids.drafty, "photography", "draft");
    await prisma.asset.create({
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

    // Someone with listings in two categories.
    await service(ids.both, "photography");
    const bothLights = await prisma.asset.create({
      data: {
        ownerId: ids.both,
        category: "lighting",
        name: `Moving heads ${runId}`,
        description: "desc",
        quantity: 2,
        price: 800,
        billingRate: "daily",
        status: "available",
      },
    });
    await post("bothPlain", ids.both);
    await post("bothAboutLights", ids.both, {
      type: "gear_offering",
      tab: "marketplace",
      assetId: bothLights.id,
    });

    await post("byPhotographer", ids.photographer);
    await post("byLights", ids.lights);
    await post("byDrafty", ids.drafty);
    await post("plain", ids.citizen);
    // A citizen's post about the photographer's listing.
    await post("aboutShoot", ids.citizen, {
      type: "service_offering",
      tab: "marketplace",
      serviceId: shoot.id,
    });
  });

  afterAll(async () => {
    const users = Object.values(ids);
    await prisma.post.deleteMany({ where: { authorId: { in: users } } });
    await prisma.service.deleteMany({ where: { ownerId: { in: users } } });
    await prisma.asset.deleteMany({ where: { ownerId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  const feed = async (categories?: string[]) => {
    const { posts: rows } = await FeedService.getFeed({
      mode: "recent",
      search: runId,
      limit: 50,
      ...(categories && { categories }),
    });
    return rows.map((p: { id: string }) => p.id).sort();
  };

  it("keeps the posts of Foxers with a live listing in the category", async () => {
    expect(await feed(["photography"])).toEqual(
      [posts.byPhotographer, posts.aboutShoot, posts.bothPlain].sort(),
    );
    expect(await feed(["lighting"])).toEqual(
      [posts.byLights, posts.bothPlain, posts.bothAboutLights].sort(),
    );
  });

  it("counts a post about a listing for that listing's category only", async () => {
    expect(await feed(["photography"])).not.toContain(posts.bothAboutLights);
  });

  it("takes several categories at once", async () => {
    expect(await feed(["photography", "lighting"])).toEqual(
      [
        posts.byPhotographer,
        posts.aboutShoot,
        posts.byLights,
        posts.bothPlain,
        posts.bothAboutLights,
      ].sort(),
    );
  });

  it("leaves out a listing that is not live", async () => {
    expect(await feed(["photography"])).not.toContain(posts.byDrafty);
  });

  it("is the whole feed without categories", async () => {
    expect(await feed()).toHaveLength(7);
  });

  it("works with For you too", async () => {
    const { posts: rows } = await FeedService.getFeed({
      mode: "foryou",
      search: runId,
      limit: 50,
      categories: ["lighting"],
    });
    expect(rows.map((p: { id: string }) => p.id).sort()).toEqual(
      [posts.byLights, posts.bothPlain, posts.bothAboutLights].sort(),
    );
  });
});

describe("categoryWhere", () => {
  it("venues is any live venue, owned or posted about", () => {
    expect(categoryWhere(["venues"])).toEqual({
      OR: [
        { venue: { status: "available" } },
        {
          venueId: null,
          serviceId: null,
          assetId: null,
          author: { OR: [{ venues: { some: { status: "available" } } }] },
        },
      ],
    });
  });

  it("matches nothing for no category it knows", () => {
    expect(categoryWhere([])).toEqual({ id: { in: [] } });
  });
});

describe("parseFeedCategories", () => {
  it("reads a comma list once each", () => {
    expect(parseFeedCategories("photography, videography,photography")).toEqual(
      ["photography", "videography"],
    );
    expect(parseFeedCategories("venues,lighting")).toEqual([
      "venues",
      "lighting",
    ]);
  });

  it("is empty when not given", () => {
    expect(parseFeedCategories(undefined)).toEqual([]);
    expect(parseFeedCategories("")).toEqual([]);
  });

  it("refuses an unknown category, a list, or too many", () => {
    expect(parseFeedCategories("photography,nope")).toBe(false);
    expect(parseFeedCategories(["photography"])).toBe(false);
    expect(
      parseFeedCategories(Array.from({ length: 21 }, () => "dj").join(",")),
    ).toEqual(["dj"]);
    expect(
      parseFeedCategories(
        "venues,dj,mc,catering,photography,videography,live_band,design,flowers,balloons,mobile_bar,food_carts,ushers,security,cleaning,hair_makeup,bridal_cars,guest_shuttles,dancers,lighting,tents",
      ),
    ).toBe(false);
  });
});
