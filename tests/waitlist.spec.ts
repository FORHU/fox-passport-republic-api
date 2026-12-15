import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import {
  createTestToken,
  seedTestUser,
  seedTestTemplate,
  seedTestEvent,
  seedTestBooking,
} from "./setup";

let userId: string;
let token: string;
let templateId: string;
let eventId: string;

const testEmail = `waitlist-main-${Date.now()}@test.com`;
const extraUserIds: string[] = [];

beforeAll(async () => {
  const user = await seedTestUser(testEmail);
  userId = user.id;
  token = createTestToken(userId, testEmail);

  const template = await seedTestTemplate(userId, 2);
  templateId = template.id;

  const event = await seedTestEvent(templateId, userId);
  eventId = event.id;
});

afterAll(async () => {
  // Clean everything: bookings → events → waitlist → templates → all test users
  const events = await prisma.event.findMany({
    where: { templateId },
    select: { id: true },
  });
  const eventIds = events.map((e) => e.id);
  if (eventIds.length > 0) {
    await prisma.booking.deleteMany({ where: { eventId: { in: eventIds } } });
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
  }
  await prisma.waitlist.deleteMany({ where: { templateId } });
  await prisma.eventTemplate.deleteMany({ where: { id: templateId } });
  const allUserIds = [userId, ...extraUserIds];
  await prisma.user.deleteMany({ where: { id: { in: allUserIds } } });
});

describe("GET /api/v1/waitlist", () => {
  it("should return empty waitlist status without auth", async () => {
    const res = await request(app).get(
      `/api/v1/waitlist?templateId=${templateId}`,
    );
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.isOnWaitlist).toBe(false);
    expect(res.body.data.position).toBeNull();
    expect(res.body.data.entryId).toBeNull();
    expect(res.body.data.totalWaiting).toBe(0);
  });

  it("should return 400 if templateId is missing", async () => {
    const res = await request(app).get("/api/v1/waitlist");
    expect(res.status).toBe(400);
  });
});

describe("GET /api/v1/waitlist/me", () => {
  let listedUserId: string;
  let listedToken: string;
  let otherUserId: string;
  let emptyToken: string;
  let removedUserId: string;
  let removedToken: string;
  let listTemplateId: string;
  let listedEntryId: string;
  let otherEntryId: string;
  let removedEntryId: string;

  beforeAll(async () => {
    const listedEmail = `listed-${Date.now()}@test.com`;
    const listedUser = await seedTestUser(listedEmail);
    listedUserId = listedUser.id;
    listedToken = createTestToken(listedUserId, listedEmail);
    listTemplateId = (await seedTestTemplate(listedUserId)).id;

    const otherEmail = `listed-other-${Date.now()}@test.com`;
    const otherUser = await seedTestUser(otherEmail);
    otherUserId = otherUser.id;

    const emptyEmail = `listed-empty-${Date.now()}@test.com`;
    const emptyUser = await seedTestUser(emptyEmail);
    emptyToken = createTestToken(emptyUser.id, emptyEmail);

    const removedEmail = `listed-removed-${Date.now()}@test.com`;
    const removedUser = await seedTestUser(removedEmail);
    removedUserId = removedUser.id;
    removedToken = createTestToken(removedUserId, removedEmail);

    extraUserIds.push(listedUserId, otherUserId, emptyUser.id, removedUserId);

    listedEntryId = (
      await prisma.waitlist.create({
        data: { templateId: listTemplateId, userId: listedUserId },
      })
    ).id;
    otherEntryId = (
      await prisma.waitlist.create({
        data: { templateId: listTemplateId, userId: otherUserId },
      })
    ).id;
    removedEntryId = (
      await prisma.waitlist.create({
        data: { templateId: listTemplateId, userId: removedUserId },
      })
    ).id;
  });

  afterAll(async () => {
    if (listTemplateId) {
      await prisma.eventTemplate.deleteMany({ where: { id: listTemplateId } });
    }
  });

  it("should require authentication", async () => {
    const res = await request(app).get("/api/v1/waitlist/me");
    expect(res.status).toBe(401);
  });

  it("should return an empty list for a Citizen with no entries", async () => {
    const res = await request(app)
      .get("/api/v1/waitlist/me")
      .set("Authorization", `Bearer ${emptyToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: [] });
  });

  it("should return only the authenticated Citizen's entries", async () => {
    const res = await request(app)
      .get(`/api/v1/waitlist/me?userId=${otherUserId}`)
      .set("Authorization", `Bearer ${listedToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({
      id: listedEntryId,
      templateId: listTemplateId,
      template: {
        id: listTemplateId,
        name: "Waitlist Test Event",
        description: "A test event for waitlist tests",
        category: "social",
        images: [],
        place: null,
      },
    });
    expect(
      res.body.data.map((entry: { id: string }) => entry.id),
    ).not.toContain(otherEntryId);
    expect(res.body.data[0]).not.toHaveProperty("userId");
  });

  it("should not include entries after they are removed", async () => {
    const deleted = await request(app)
      .delete(`/api/v1/waitlist/${removedEntryId}`)
      .set("Authorization", `Bearer ${removedToken}`);
    expect(deleted.status).toBe(200);

    const res = await request(app)
      .get("/api/v1/waitlist/me")
      .set("Authorization", `Bearer ${removedToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, data: [] });
  });
});

describe("POST /api/v1/waitlist", () => {
  it("should return 401 without auth token", async () => {
    const res = await request(app)
      .post("/api/v1/waitlist")
      .send({ templateId });
    expect(res.status).toBe(401);
  });

  it("should not accept a different Citizen id from the request body", async () => {
    const otherEmail = `spoofed-waiter-${Date.now()}@test.com`;
    const other = await seedTestUser(otherEmail);
    extraUserIds.push(other.id);

    const res = await request(app)
      .post("/api/v1/waitlist")
      .set("Authorization", `Bearer ${token}`)
      .send({ templateId, userId: other.id });

    expect(res.status).toBe(400);
    expect(
      await prisma.waitlist.findUnique({
        where: { templateId_userId: { templateId, userId: other.id } },
      }),
    ).toBeNull();
  });

  it("should reject join when template has no maxAttendees", async () => {
    const user2 = await seedTestUser(`no-limit-${Date.now()}@test.com`);
    extraUserIds.push(user2.id);
    const noLimitTemplate = await seedTestTemplate(user2.id, null);

    const res = await request(app)
      .post("/api/v1/waitlist")
      .set("Authorization", `Bearer ${token}`)
      .send({ templateId: noLimitTemplate.id });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain("no capacity limit");
  });

  it("should reject join when event is not at capacity", async () => {
    const res = await request(app)
      .post("/api/v1/waitlist")
      .set("Authorization", `Bearer ${token}`)
      .send({ templateId });

    expect(res.status).toBe(400);
    expect(res.body.message).toContain("not at capacity");
  });

  it("should join the waitlist when at capacity", async () => {
    // Fill the template: maxAttendees=2, create 2 bookings (guestCount=1 each)
    await seedTestBooking(eventId, userId, 1);

    const fillerEmail = `filler-${Date.now()}@test.com`;
    const filler = await seedTestUser(fillerEmail);
    extraUserIds.push(filler.id);
    await seedTestBooking(eventId, filler.id, 1);

    // Now the template is at capacity (2 guests >= maxAttendees 2)
    const waiterEmail = `waiter-${Date.now()}@test.com`;
    const waiter = await seedTestUser(waiterEmail);
    extraUserIds.push(waiter.id);
    const waiterToken = createTestToken(waiter.id, waiterEmail);

    const res = await request(app)
      .post("/api/v1/waitlist")
      .set("Authorization", `Bearer ${waiterToken}`)
      .send({ templateId });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.position).toBe(1);
    expect(res.body.data.totalWaiting).toBe(1);
  });
});

describe("GET /api/v1/waitlist (after joining)", () => {
  let waiterId: string;
  let waiterToken: string;
  let entryId: string;

  beforeAll(async () => {
    // Clean any leftover waitlist entries from previous tests
    await prisma.waitlist.deleteMany({ where: { templateId } });

    // Fill the template
    await seedTestBooking(eventId, userId, 1);
    const filler = await seedTestUser(`fill2-${Date.now()}@test.com`);
    extraUserIds.push(filler.id);
    await seedTestBooking(eventId, filler.id, 1);

    waiterId = (await seedTestUser(`wait2-${Date.now()}@test.com`)).id;
    extraUserIds.push(waiterId);
    waiterToken = createTestToken(waiterId, `wait2-${Date.now()}@test.com`);

    // Join waitlist
    const joinRes = await request(app)
      .post("/api/v1/waitlist")
      .set("Authorization", `Bearer ${waiterToken}`)
      .send({ templateId });

    entryId = joinRes.body.data.entry.id;
  });

  it("should show the user's position on the waitlist", async () => {
    const res = await request(app)
      .get(`/api/v1/waitlist?templateId=${templateId}`)
      .set("Authorization", `Bearer ${waiterToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.isOnWaitlist).toBe(true);
    expect(res.body.data.position).toBe(1);
    expect(res.body.data.entryId).toBe(entryId);
    expect(res.body.data.totalWaiting).toBe(1);
  });

  it("should not show position for a different user", async () => {
    const otherEmail = `other-${Date.now()}@test.com`;
    const otherUser = await seedTestUser(otherEmail);
    extraUserIds.push(otherUser.id);
    const otherToken = createTestToken(otherUser.id, otherEmail);

    const res = await request(app)
      .get(`/api/v1/waitlist?templateId=${templateId}`)
      .set("Authorization", `Bearer ${otherToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.isOnWaitlist).toBe(false);
  });
});

describe("DELETE /api/v1/waitlist/:id", () => {
  let waiterId: string;
  let waiterToken: string;
  let entryId: string;

  beforeAll(async () => {
    // Fill the template
    await seedTestBooking(eventId, userId, 1);
    const filler = await seedTestUser(`delfiller-${Date.now()}@test.com`);
    extraUserIds.push(filler.id);
    await seedTestBooking(eventId, filler.id, 1);

    waiterId = (await seedTestUser(`delwaiter-${Date.now()}@test.com`)).id;
    extraUserIds.push(waiterId);
    waiterToken = createTestToken(waiterId, `delwaiter-${Date.now()}@test.com`);

    const joinRes = await request(app)
      .post("/api/v1/waitlist")
      .set("Authorization", `Bearer ${waiterToken}`)
      .send({ templateId });

    entryId = joinRes.body.data.entry.id;
  });

  it("should not let another Citizen remove the entry", async () => {
    const otherEmail = `foreign-leaver-${Date.now()}@test.com`;
    const other = await seedTestUser(otherEmail);
    extraUserIds.push(other.id);
    const otherToken = createTestToken(other.id, otherEmail);

    const res = await request(app)
      .delete(`/api/v1/waitlist/${entryId}`)
      .set("Authorization", `Bearer ${otherToken}`);

    expect(res.status).toBe(404);
    expect(
      await prisma.waitlist.findUnique({ where: { id: entryId } }),
    ).not.toBeNull();
  });

  it("should leave the waitlist", async () => {
    const res = await request(app)
      .delete(`/api/v1/waitlist/${entryId}`)
      .set("Authorization", `Bearer ${waiterToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    // Verify removed
    const statusRes = await request(app)
      .get(`/api/v1/waitlist?templateId=${templateId}`)
      .set("Authorization", `Bearer ${waiterToken}`);

    expect(statusRes.body.data.isOnWaitlist).toBe(false);
  });

  it("should treat leaving the same entry twice as harmless", async () => {
    const res = await request(app)
      .delete(`/api/v1/waitlist/${entryId}`)
      .set("Authorization", `Bearer ${waiterToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it("should return 401 without auth", async () => {
    const res = await request(app).delete(`/api/v1/waitlist/some-id`);
    expect(res.status).toBe(401);
  });

  it("should treat a non-existent entry as already removed", async () => {
    const res = await request(app)
      .delete("/api/v1/waitlist/non-existent-id")
      .set("Authorization", `Bearer ${waiterToken}`);
    expect(res.status).toBe(200);
  });
});

describe("Duplicate join prevention", () => {
  let dupeUserId: string;
  let dupeToken: string;
  let concurrentUserId: string;
  let concurrentToken: string;

  beforeAll(async () => {
    await seedTestBooking(eventId, userId, 1);
    const filler = await seedTestUser(`dupfiller-${Date.now()}@test.com`);
    extraUserIds.push(filler.id);
    await seedTestBooking(eventId, filler.id, 1);

    dupeUserId = (await seedTestUser(`dupe-${Date.now()}@test.com`)).id;
    extraUserIds.push(dupeUserId);
    dupeToken = createTestToken(dupeUserId, `dupe-${Date.now()}@test.com`);

    // First join
    await request(app)
      .post("/api/v1/waitlist")
      .set("Authorization", `Bearer ${dupeToken}`)
      .send({ templateId });

    const concurrentEmail = `concurrent-${Date.now()}@test.com`;
    const concurrentUser = await seedTestUser(concurrentEmail);
    concurrentUserId = concurrentUser.id;
    extraUserIds.push(concurrentUserId);
    concurrentToken = createTestToken(concurrentUserId, concurrentEmail);
  });

  it("should return the existing entry for a repeated join", async () => {
    const first = await prisma.waitlist.findUnique({
      where: { templateId_userId: { templateId, userId: dupeUserId } },
    });
    const res = await request(app)
      .post("/api/v1/waitlist")
      .set("Authorization", `Bearer ${dupeToken}`)
      .send({ templateId });

    expect(res.status).toBe(201);
    expect(res.body.data.entry.id).toBe(first?.id);
    expect(
      await prisma.waitlist.count({
        where: { templateId, userId: dupeUserId },
      }),
    ).toBe(1);
  });

  it("should keep concurrent joins to one owned entry", async () => {
    const [first, second] = await Promise.all([
      request(app)
        .post("/api/v1/waitlist")
        .set("Authorization", `Bearer ${concurrentToken}`)
        .send({ templateId }),
      request(app)
        .post("/api/v1/waitlist")
        .set("Authorization", `Bearer ${concurrentToken}`)
        .send({ templateId }),
    ]);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(first.body.data.entry.id).toBe(second.body.data.entry.id);
    expect(first.body.data.entry.userId).toBe(concurrentUserId);
    expect(
      await prisma.waitlist.count({
        where: { templateId, userId: concurrentUserId },
      }),
    ).toBe(1);
  });
});
