import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import FeedService from "../src/modules/feed/feed.service";
import {
  categoryWhere,
  FEED_CATEGORIES,
} from "../src/modules/feed/feed.repository";
import { parseFeedCategories } from "../src/modules/feed/feed.controller";

/**
 * api#890: Events on Home's category row. The feed narrowed to `events`
 * keeps posts about an event made from a public, published package, and the
 * package owners' own posts; the map shows those packages' pins.
 */
describe("feed narrowed to events", () => {
  const runId = Math.random().toString(36).substring(7);
  const ids: Record<string, string> = {};
  const posts: Record<string, string> = {};
  const templates: Record<string, string> = {};
  // A box no other test data sits in.
  const spot = { lat: 7.123457, lng: 125.654321 };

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

  const template = async (
    key: string,
    ownerId: string,
    data: { status: "published" | "draft"; isPublic: boolean },
  ) => {
    const t = await prisma.eventTemplate.create({
      data: {
        ownerId,
        name: `${key} ${runId}`,
        description: "desc",
        category: "social",
        ...spot,
        ...data,
      },
    });
    templates[key] = t.id;
    return t.id;
  };

  const eventFrom = (clientId: string, templateId: string) =>
    prisma.event.create({
      data: {
        clientId,
        organizerId: clientId,
        templateId,
        name: `Party ${runId}`,
        description: "desc",
        eventCategory: "social",
        startAt: new Date(Date.now() + 86_400_000),
        endAt: new Date(Date.now() + 2 * 86_400_000),
        guestCount: 10,
        totalAmount: 0,
      },
    });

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

  beforeAll(async () => {
    for (const key of ["foxer", "drafter", "privateFoxer", "citizen"]) {
      await user(key);
    }
    const open = await template("open", ids.foxer, {
      status: "published",
      isPublic: true,
    });
    const draft = await template("draft", ids.drafter, {
      status: "draft",
      isPublic: true,
    });
    await template("private", ids.privateFoxer, {
      status: "published",
      isPublic: false,
    });

    const fromOpen = await eventFrom(ids.citizen, open);
    const fromDraft = await eventFrom(ids.citizen, draft);

    await post("byFoxer", ids.foxer);
    await post("byDrafter", ids.drafter);
    await post("byPrivateFoxer", ids.privateFoxer);
    await post("plain", ids.citizen);
    await post("aboutOpenEvent", ids.citizen, { eventId: fromOpen.id });
    await post("aboutDraftEvent", ids.citizen, { eventId: fromDraft.id });
  });

  afterAll(async () => {
    const users = Object.values(ids);
    await prisma.post.deleteMany({ where: { authorId: { in: users } } });
    await prisma.event.deleteMany({ where: { clientId: { in: users } } });
    await prisma.eventTemplate.deleteMany({
      where: { ownerId: { in: users } },
    });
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

  it("keeps posts about a public package's event, and its owner's", async () => {
    expect(await feed(["events"])).toEqual(
      [posts.byFoxer, posts.aboutOpenEvent].sort(),
    );
  });

  it("leaves out draft and private packages", async () => {
    const rows = await feed(["events"]);
    expect(rows).not.toContain(posts.byDrafter);
    expect(rows).not.toContain(posts.aboutDraftEvent);
    expect(rows).not.toContain(posts.byPrivateFoxer);
  });

  it("is still the whole feed without categories", async () => {
    expect(await feed()).toHaveLength(6);
  });

  it("puts the public packages on the map with Events chosen", async () => {
    const pins = await FeedService.getMapPins({
      box: {
        north: spot.lat + 0.0001,
        south: spot.lat - 0.0001,
        east: spot.lng + 0.0001,
        west: spot.lng - 0.0001,
      },
      categories: ["events"],
    });
    const found = pins.map((p) => p.id);
    expect(found).toContain(templates.open);
    expect(found).not.toContain(templates.draft);
    expect(found).not.toContain(templates.private);
  });

  it("leaves the packages off the map for another category", async () => {
    const pins = await FeedService.getMapPins({
      box: {
        north: spot.lat + 0.0001,
        south: spot.lat - 0.0001,
        east: spot.lng + 0.0001,
        west: spot.lng - 0.0001,
      },
      categories: ["photography"],
    });
    expect(pins.map((p) => p.id)).not.toContain(templates.open);
  });
});

describe("events as a feed category (api#890)", () => {
  it("is a category the feed takes", () => {
    expect(FEED_CATEGORIES).toContain("events");
    expect(parseFeedCategories("events")).toEqual(["events"]);
    expect(parseFeedCategories("events,venues")).toEqual(["events", "venues"]);
  });

  it("is a post about such a package's event, or its owner's own", () => {
    const template = { isPublic: true, status: "published" };
    expect(categoryWhere(["events"])).toEqual({
      OR: [
        { event: { template } },
        {
          venueId: null,
          serviceId: null,
          assetId: null,
          author: { OR: [{ eventTemplates: { some: template } }] },
        },
      ],
    });
  });
});
