import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import FeedService, { boxAround } from "../src/modules/feed/feed.service";

/**
 * api#871: the Home map's pins: events, venues and Provider Foxers' listings
 * in a box or nearest a point, each with the reel to play. The fixtures sit
 * in the South Pacific, where nothing else in the database is.
 */
describe("Home map pins", () => {
  const runId = Math.random().toString(36).substring(7);
  const at = { lat: -40, lng: -140 };
  const ids: Record<string, string> = {};
  const users: string[] = [];

  const user = async (key: string, roles: string[]) => {
    const u = await prisma.user.create({
      data: {
        email: `${key}_${runId}@test.com`,
        username: `${key}_${runId}`,
        password: "pw",
        roleType: roles as never,
        name: `${key} ${runId}`,
      },
    });
    users.push(u.id);
    return u.id;
  };

  const service = (ownerId: string, lat: number, lng: number, extra = {}) =>
    prisma.service.create({
      data: {
        ownerId,
        category: "photography",
        name: `Shoot ${runId}`,
        description: "desc",
        price: 1200,
        billingRate: "hourly",
        status: "available",
        city: "Nowhere",
        lat,
        lng,
        ...extra,
      },
    });

  const video = (authorId: string, extra = {}) =>
    prisma.post.create({
      data: {
        authorId,
        type: "citizen_experience",
        tab: "community",
        content: `reel ${runId}`,
        mediaUrls: ["https://cdn.example.com/r.mp4?sig=1"],
        ...extra,
      },
    });

  beforeAll(async () => {
    const pro = await user("pro", ["providerFoxer"]);
    ids.pro = pro;
    const gearPro = await user("gear", ["providerFoxer"]);
    const notPro = await user("notpro", []);
    const mayor = await user("mayor", ["venueFoxer"]);
    const host = await user("host", ["eventFoxer"]);
    ids.host = host;

    const shoot = await service(pro, -40.001, -140.001);
    ids.shoot = shoot.id;
    await prisma.file.create({
      data: {
        url: `https://example.com/${runId}.jpg`,
        name: "a.jpg",
        type: "image/jpeg",
        serviceId: shoot.id,
      },
    });
    ids.shootReel = (
      await video(pro, { type: "service_offering", serviceId: shoot.id })
    ).id;
    ids.draft = (await service(pro, -40.002, -140.002, { status: "draft" })).id;
    ids.notPro = (await service(notPro, -40.002, -140.002)).id;
    ids.far = (await service(pro, -45, -140)).id;

    ids.lights = (
      await prisma.asset.create({
        data: {
          ownerId: gearPro,
          category: "lighting",
          name: `Par cans ${runId}`,
          description: "desc",
          quantity: 2,
          price: 500,
          billingRate: "daily",
          status: "available",
          lat: -40.01,
          lng: -140.01,
        },
      })
    ).id;
    // About nothing in particular: still the owner's reel to play.
    ids.gearReel = (await video(gearPro)).id;

    ids.hall = (
      await prisma.venue.create({
        data: {
          mayorId: mayor,
          category: "indoor",
          name: `Hall ${runId}`,
          description: "A hall",
          capacity: 100,
          price: 9000,
          billingRate: "daily",
          address: "1 Test Street",
          city: "Nowhere",
          country: "Philippines",
          status: "available",
          lat: -40.02,
          lng: -140,
        },
      })
    ).id;

    const template = await prisma.eventTemplate.create({
      data: {
        ownerId: host,
        name: `Party ${runId}`,
        description: "desc",
        category: "social",
        status: "published",
        isPublic: true,
        targetCity: "Nowhere",
        lat: -40.005,
        lng: -140.02,
        templateVenues: {
          create: { venueId: ids.hall, agreedPrice: 9000, matched: true },
        },
      },
    });
    ids.party = template.id;
    const event = await prisma.event.create({
      data: {
        clientId: host,
        organizerId: host,
        templateId: template.id,
        name: template.name,
        description: "desc",
        eventCategory: "social",
        startAt: new Date(Date.now() + 86_400_000),
        endAt: new Date(Date.now() + 90_000_000),
        guestCount: 50,
        totalAmount: 0,
      },
    });
    ids.event = event.id;
    ids.partyReel = (
      await video(host, { type: "event_announcement", eventId: event.id })
    ).id;
  });

  afterAll(async () => {
    await prisma.post.deleteMany({ where: { authorId: { in: users } } });
    await prisma.event.deleteMany({ where: { id: ids.event } });
    await prisma.eventTemplateVenue.deleteMany({
      where: { templateId: ids.party },
    });
    await prisma.eventTemplate.deleteMany({ where: { id: ids.party } });
    await prisma.file.deleteMany({
      where: { service: { ownerId: { in: users } } },
    });
    await prisma.service.deleteMany({ where: { ownerId: { in: users } } });
    await prisma.asset.deleteMany({ where: { ownerId: { in: users } } });
    await prisma.venue.deleteMany({ where: { mayorId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  const box = boxAround(at, 0.1);
  const kinds = (pins: { kind: string; id: string }[]) =>
    pins.map((p) => `${p.kind}:${p.id}`).sort();

  it("All: events, venues, services and gear in the box", async () => {
    const pins = await FeedService.getMapPins({ box });
    expect(kinds(pins)).toEqual(
      [
        `event:${ids.party}`,
        `venue:${ids.hall}`,
        `service:${ids.shoot}`,
        `asset:${ids.lights}`,
      ].sort(),
    );
  });

  it("gives each pin what its card shows, and the reel to play", async () => {
    const pins = await FeedService.getMapPins({ box });
    const by = (id: string) => pins.find((p) => p.id === id)!;
    expect(by(ids.shoot)).toEqual({
      kind: "service",
      id: ids.shoot,
      name: `Shoot ${runId}`,
      category: "photography",
      city: "Nowhere",
      lat: -40.001,
      lng: -140.001,
      price: 1200,
      billingRate: "hourly",
      imageUrl: `https://example.com/${runId}.jpg`,
      ownerId: ids.pro,
      ownerName: `pro ${runId}`,
      reelPostId: ids.shootReel,
    });
    expect(by(ids.lights).reelPostId).toBe(ids.gearReel);
    expect(by(ids.hall).reelPostId).toBeNull();
    expect(by(ids.party)).toMatchObject({
      category: "social",
      ownerId: ids.host,
      ownerName: `host ${runId}`,
      reelPostId: ids.partyReel,
    });
    expect(by(ids.party).price).toBeGreaterThan(0);
  });

  it("leaves out drafts and listings by people who are not Providers", async () => {
    const found = (await FeedService.getMapPins({ box })).map((p) => p.id);
    expect(found).not.toContain(ids.draft);
    expect(found).not.toContain(ids.notPro);
  });

  it("a category is its listings only, no events", async () => {
    expect(
      kinds(await FeedService.getMapPins({ box, categories: ["photography"] })),
    ).toEqual([`service:${ids.shoot}`]);
    expect(
      kinds(await FeedService.getMapPins({ box, categories: ["venues"] })),
    ).toEqual([`venue:${ids.hall}`]);
  });

  it("nearest a point: widens until it finds some, nearest first", async () => {
    const pins = await FeedService.getMapPins({
      near: at,
      categories: ["photography"],
    });
    expect(pins.map((p) => p.id)).toEqual([ids.shoot, ids.far]);
  });

  it("limits how many come back", async () => {
    expect(await FeedService.getMapPins({ near: at, limit: 2 })).toHaveLength(
      2,
    );
  });
});
