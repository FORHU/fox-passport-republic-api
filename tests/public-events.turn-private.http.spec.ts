import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import request from "supertest";
import type { SystemRole } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { bookingCache } from "../src/utils/cache-namespaces";
import { createTestToken } from "./setup";
import app from "../src/app";

/**
 * A public event turned private (api#577): the people who joined (api#566)
 * are told and asked whether they still go; no answer keeps their place, and
 * the citizen who booked sees each answer.
 */
describe("public event turned private (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let host: Person, owner: Person, ana: Person, ben: Person, other: Person;
  let venueId: string, eventId: string, bookingId: string;
  const startAt = new Date(Date.now() + 10 * 86_400_000);
  const endAt = new Date(startAt.getTime() + 6 * 3_600_000);
  const listing = {
    visibility: "public",
    name: `Garden party ${run}`,
    description: "Bring a friend",
    openSpots: 3,
  };

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `private_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const base = `/api/v1/bookings/public`;
  const join = (u: Person) =>
    request(app)
      .post(`${base}/${bookingId}/join`)
      .set("Authorization", auth(u));
  const detail = (u: Person) =>
    request(app).get(`${base}/${bookingId}`).set("Authorization", auth(u));
  const answer = (u: Person, stay: unknown) =>
    request(app)
      .post(`${base}/${bookingId}/answer`)
      .set("Authorization", auth(u))
      .send({ stay });
  const visibility = (body: object) =>
    request(app)
      .put(`/api/v1/bookings/${bookingId}/visibility`)
      .set("Authorization", auth(owner))
      .send(body);
  const makePrivate = () => visibility({ visibility: "private" });
  const makePublic = async () => {
    const res = await visibility(listing);
    if (res.status === 200) {
      await prisma.bookingPublicListing.update({
        where: { bookingId },
        data: { agreedAt: new Date() },
      });
    }
    return res;
  };
  const asked = (u: Person) =>
    prisma.notification.count({
      where: { userId: u.id, type: "PUBLIC_EVENT_TURNED_PRIVATE" },
    });
  const place = (u: Person) =>
    prisma.bookingAttendee.findFirst({
      where: { bookingId, userId: u.id },
    });

  beforeAll(async () => {
    host = await makeUser("host");
    owner = await makeUser("owner");
    ana = await makeUser("ana");
    ben = await makeUser("ben");
    other = await makeUser("other");
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: host.id,
          category: "indoor",
          name: `Private hall ${run}`,
          description: "d",
          capacity: 10,
          price: 1000,
          billingRate: "daily",
          address: "9 Quiet Street",
          city: "Davao City",
          country: "Philippines",
          status: "available",
        },
      })
    ).id;
    eventId = (
      await prisma.event.create({
        data: {
          clientId: owner.id,
          organizerId: host.id,
          name: `Turned private ${run}`,
          description: "d",
          eventCategory: "other",
          startAt,
          endAt,
          guestCount: 6,
          totalAmount: 100,
          requestStatus: "approved",
        },
      })
    ).id;
    bookingId = (
      await prisma.booking.create({
        data: {
          eventId,
          userId: owner.id,
          guestCount: 6,
          totalAmount: 100,
          status: "confirmed",
          startAt,
          endAt,
        },
      })
    ).id;
    await prisma.eventVenueTransaction.create({
      data: {
        eventId,
        bookingId,
        venueId,
        providerId: host.id,
        agreedPrice: 100,
        status: "approved",
      },
    });
  });

  beforeEach(async () => {
    process.env.PUBLIC_EVENTS = "true";
    await prisma.notification.deleteMany({
      where: { userId: { in: [ana.id, ben.id, other.id] } },
    });
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.bookingPublicListing.deleteMany({ where: { bookingId } });
    await prisma.booking.update({
      where: { id: bookingId },
      data: { startAt, status: "confirmed" },
    });
    expect((await makePublic()).status).toBe(200);
  });

  afterAll(async () => {
    delete process.env.PUBLIC_EVENTS;
    await prisma.notification.deleteMany({
      where: { userId: { in: [ana.id, ben.id, other.id] } },
    });
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.bookingPublicListing.deleteMany({ where: { bookingId } });
    await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.delete({ where: { id: eventId } });
    await prisma.venue.delete({ where: { id: venueId } });
    await prisma.user.deleteMany({
      where: {
        id: { in: [host.id, owner.id, ana.id, ben.id, other.id] },
      },
    });
  });

  it("tells everyone who joined, and only them, once it turns private", async () => {
    await join(ana);
    await join(ben);
    await prisma.bookingAttendee.create({
      data: {
        bookingId,
        userId: other.id,
        firstName: "Invited",
        lastName: "Friend",
        invitedById: owner.id,
      },
    });

    expect((await makePrivate()).status).toBe(200);

    expect(await asked(ana)).toBe(1);
    expect(await asked(ben)).toBe(1);
    expect(await asked(other)).toBe(0);
    const note = await prisma.notification.findFirst({
      where: { userId: ana.id, type: "PUBLIC_EVENT_TURNED_PRIVATE" },
    });
    expect(note!.message).toContain(`Turned private ${run}`);
    expect(note!.metadata).toMatchObject({ bookingId });
    expect((await place(ana))!.askedToStayAt).toBeInstanceOf(Date);
    expect((await place(other))!.askedToStayAt).toBeNull();
  });

  it("lets someone who joined still read it and answer; others can't", async () => {
    await join(ana);
    await makePrivate();

    const mine = await detail(ana);
    expect(mine.status).toBe(200);
    expect(mine.body.data).toMatchObject({
      isPublic: false,
      joined: true,
      name: `Turned private ${run}`,
      address: "9 Quiet Street",
      askedToStay: true,
      stays: null,
    });
    expect((await detail(other)).status).toBe(404);
  });

  it("keeps the place of someone who says they still go", async () => {
    await join(ana);
    await makePrivate();
    const res = await answer(ana, true);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ stays: true });
    expect((await place(ana))!.staysAfterPrivate).toBe(true);
    expect((await detail(ana)).body.data).toMatchObject({
      askedToStay: false,
      stays: true,
    });

    // The citizen who booked sees each answer on their booking.
    const booking = await request(app)
      .get(`/api/v1/bookings/${bookingId}`)
      .set("Authorization", auth(owner));
    const row = booking.body.data.attendees.find(
      (a: { userId: string }) => a.userId === ana.id,
    );
    expect(row).toMatchObject({ staysAfterPrivate: true });
    expect(row.askedToStayAt).toBeTruthy();
  });

  it("frees the place of someone who won't go", async () => {
    await join(ana);
    await makePrivate();
    expect((await answer(ana, false)).status).toBe(200);
    expect(await place(ana)).toBeNull();
    expect(
      await prisma.bookingPublicListing.findUnique({ where: { bookingId } }),
    ).toBeNull();
  });

  it("keeps the place of someone who doesn't answer", async () => {
    await join(ana);
    await makePrivate();
    const kept = await place(ana);
    expect(kept).not.toBeNull();
    expect(kept!.staysAfterPrivate).toBeNull();
  });

  it("refuses an answer from someone not asked, not joined, or too late", async () => {
    await join(ana);
    const notAsked = await answer(ana, true);
    expect(notAsked.status).toBe(409);
    expect(notAsked.body.code).toBe("NOT_ASKED");

    await makePrivate();
    expect((await answer(other, true)).status).toBe(404);
    expect((await answer(ana, "maybe")).status).toBe(400);

    await prisma.booking.update({
      where: { id: bookingId },
      data: { startAt: new Date(Date.now() - 60_000) },
    });
    const late = await answer(ana, true);
    expect(late.status).toBe(409);
    expect(late.body.code).toBe("EVENT_CLOSED");
  });

  it("doesn't ask again after it turns public and private again", async () => {
    await join(ana);
    await makePrivate();
    await answer(ana, true);
    expect((await makePublic()).status).toBe(200);
    await join(ben);
    await makePrivate();

    expect(await asked(ana)).toBe(1);
    expect(await asked(ben)).toBe(1);
    expect((await place(ana))!.staysAfterPrivate).toBe(true);
  });

  it("gives the spot back when someone who won't go leaves a public-again event", async () => {
    await join(ana);
    await makePrivate();
    await makePublic();
    // Re-opened with 3 open spots; ana still holds her place.
    expect((await answer(ana, false)).status).toBe(200);
    expect(
      await prisma.bookingPublicListing.findUnique({ where: { bookingId } }),
    ).toMatchObject({ openSpots: 4 });
  });

  it("answers not found with public events off", async () => {
    await join(ana);
    await makePrivate();
    process.env.PUBLIC_EVENTS = "false";
    expect((await answer(ana, true)).status).toBe(404);
  });

  it("clears the cached booking when someone joins, leaves or answers", async () => {
    const bump = vi.spyOn(bookingCache, "invalidateAll");
    try {
      await join(ana);
      expect(bump).toHaveBeenCalled();
      bump.mockClear();
      await makePrivate();
      expect(bump).toHaveBeenCalled();
      bump.mockClear();
      await answer(ana, true);
      expect(bump).toHaveBeenCalled();
      bump.mockClear();
      await request(app)
        .delete(`${base}/${bookingId}/join`)
        .set("Authorization", auth(ana));
      expect(bump).toHaveBeenCalled();
    } finally {
      bump.mockRestore();
    }
  });
});
