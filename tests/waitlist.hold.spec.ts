import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import WaitlistSvc, {
  WAITLIST_HOLD_MS,
} from "../src/modules/waitlist/waitlist.service";
import { seedTestTemplate, seedTestEvent } from "./setup";

/**
 * A spot that opens on a full package is held for the next person in line
 * for 2 hours, then passes on (api#865).
 */
describe("waitlist holds", () => {
  const run = Math.random().toString(36).slice(2, 8);
  let owner: string, a: string, b: string, c: string;
  let templateId: string, eventId: string;
  let freed: string;
  const users: string[] = [];

  const makeUser = async (name: string) => {
    const { id } = await prisma.user.create({
      data: { email: `hold_${name}_${run}@test.com`, password: "pw", name },
      select: { id: true },
    });
    users.push(id);
    return id;
  };
  const book = async (userId: string) =>
    (
      await prisma.booking.create({
        data: {
          eventId,
          userId,
          guestCount: 1,
          totalAmount: 100,
          status: "confirmed",
          startAt: new Date(Date.now() + 7 * 86_400_000),
          endAt: new Date(Date.now() + 7 * 86_400_000 + 3_600_000),
        },
      })
    ).id;
  const holdOf = async (userId: string) =>
    (
      await prisma.waitlist.findUnique({
        where: { templateId_userId: { templateId, userId } },
      })
    )?.offerExpiresAt ?? null;
  const told = (userId: string, type: string) =>
    prisma.notification.count({ where: { userId, type } });

  beforeAll(async () => {
    owner = await makeUser("owner");
    a = await makeUser("a");
    b = await makeUser("b");
    c = await makeUser("c");
    templateId = (await seedTestTemplate(owner, 2)).id;
    eventId = (await seedTestEvent(templateId, owner)).id;
    freed = await book(owner);
    await book(owner);
    // In line: a, then b, then c.
    for (const [i, userId] of [a, b, c].entries()) {
      await prisma.waitlist.create({
        data: {
          templateId,
          userId,
          createdAt: new Date(Date.now() - (10 - i) * 60_000),
        },
      });
    }
  });

  afterAll(async () => {
    await prisma.notification.deleteMany({ where: { userId: { in: users } } });
    await prisma.waitlist.deleteMany({ where: { templateId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.eventTemplate.deleteMany({ where: { id: templateId } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("holds nothing while the package is full", async () => {
    expect(await WaitlistSvc.offerOpenSpots(templateId)).toHaveLength(0);
    expect(await holdOf(a)).toBeNull();
  });

  it("holds a freed spot for the first in line only, once, for 2 hours", async () => {
    await prisma.booking.update({
      where: { id: freed },
      data: { status: "cancelled" },
    });
    const before = Date.now();
    // Two instances at once still hold one spot.
    await Promise.all([
      WaitlistSvc.offerOpenSpots(templateId),
      WaitlistSvc.offerOpenSpots(templateId),
    ]);
    const until = await holdOf(a);
    expect(until).not.toBeNull();
    expect(until!.getTime()).toBeGreaterThanOrEqual(
      before + WAITLIST_HOLD_MS - 1000,
    );
    expect(await holdOf(b)).toBeNull();
    expect(await told(a, "waitlist_spot_available")).toBe(1);
    expect(await told(b, "waitlist_spot_available")).toBe(0);
  });

  it("lets only the holder take the held spot", async () => {
    expect(await WaitlistSvc.hasRoomFor(templateId, 2, a)).toBe(true);
    expect(await WaitlistSvc.hasRoomFor(templateId, 2, b)).toBe(false);
  });

  it("shows the holder until when", async () => {
    const mine = await WaitlistSvc.getWaitlistStatus(templateId, a);
    expect(mine.offerExpiresAt).toEqual(await holdOf(a));
    const theirs = await WaitlistSvc.getWaitlistStatus(templateId, b);
    expect(theirs.offerExpiresAt).toBeNull();
    const [entry] = await WaitlistSvc.getActiveEntriesForUser(a);
    expect(entry.offerExpiresAt).toEqual(await holdOf(a));
  });

  it("counts the held spot as taken on the package page", async () => {
    const res = await request(app).get(
      `/api/v1/event-templates/browse/${templateId}`,
    );
    expect(res.status).toBe(200);
    // One booking left, plus the spot held for a.
    expect(res.body.data.currentAttendees).toBe(2);
    expect(res.body.data.maxAttendees).toBe(2);
  });

  it("passes a hold that ran out to the next person, and tells both", async () => {
    await prisma.waitlist.update({
      where: { templateId_userId: { templateId, userId: a } },
      data: { offerExpiresAt: new Date(Date.now() - 60_000) },
    });
    await WaitlistSvc.sweep();
    await WaitlistSvc.sweep();
    expect(
      await prisma.waitlist.count({ where: { templateId, userId: a } }),
    ).toBe(0);
    expect(await told(a, "waitlist_hold_ended")).toBe(1);
    expect(await holdOf(b)).not.toBeNull();
    expect(await told(b, "waitlist_spot_available")).toBe(1);
    expect(await holdOf(c)).toBeNull();
  });

  it("clears the holder's place once they book", async () => {
    await WaitlistSvc.booked(templateId, b);
    expect(
      await prisma.waitlist.count({ where: { templateId, userId: b } }),
    ).toBe(0);
  });
});
