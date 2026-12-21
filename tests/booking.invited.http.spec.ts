import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

/** The events a signed-in person is a guest at (api#844). */
describe("invited events (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const DAY = 86_400_000;
  const STREET = `12 Secret St ${run}`;
  type Person = { id: string; email: string };
  let host: Person, booker: Person, guest: Person, other: Person;
  let placeId: string;
  const eventIds: string[] = [];

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `invited_${name}_${run}@test.com`,
        password: "pw",
        name: `${name} Person`,
        isEmailVerified: true,
      },
      select: { id: true, email: true },
    });

  /** A booked event `days` from now, lasting six hours. */
  const book = async (name: string, days: number, data = {}) => {
    const startAt = new Date(Date.now() + days * DAY);
    const endAt = new Date(startAt.getTime() + 6 * 3_600_000);
    const event = await prisma.event.create({
      data: {
        clientId: booker.id,
        organizerId: host.id,
        placeId,
        name: `${name} ${run}`,
        description: "d",
        eventCategory: "other",
        startAt,
        endAt,
        guestCount: 3,
        totalAmount: 987_654,
      },
    });
    eventIds.push(event.id);
    return prisma.booking.create({
      data: {
        eventId: event.id,
        userId: booker.id,
        guestCount: 3,
        totalAmount: 987_654,
        startAt,
        endAt,
        status: "confirmed",
        ...data,
      },
    });
  };
  const invite = (bookingId: string, data: Record<string, unknown> = {}) =>
    prisma.bookingAttendee.create({
      data: {
        bookingId,
        firstName: "Ana",
        lastName: "Guest",
        userId: guest.id,
        invitedAt: new Date(),
        ...data,
      },
    });
  const list = (u?: Person, query = "") => {
    const req = request(app).get(`/api/v1/bookings/invited${query}`);
    if (u) {
      req.set("Authorization", `Bearer ${createTestToken(u.id, u.email)}`);
    }
    return req;
  };
  const states = async (u: Person, query = "") =>
    (await list(u, query)).body.data.map((e: { state: string }) => e.state);

  beforeAll(async () => {
    host = await makeUser("host");
    booker = await makeUser("booker");
    guest = await makeUser("guest");
    other = await makeUser("other");
    placeId = (
      await prisma.place.create({
        data: {
          creatorId: host.id,
          name: `Garden ${run}`,
          city: "Makati",
          country: "Philippines",
          addressLine: STREET,
          lat: 14.5512345,
          lng: 121.0212345,
        },
      })
    ).id;
  });

  const clear = async () => {
    await prisma.booking.deleteMany({ where: { eventId: { in: eventIds } } });
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    eventIds.length = 0;
  };
  beforeEach(clear);
  afterAll(async () => {
    await clear();
    await prisma.place.deleteMany({ where: { id: placeId } });
    await prisma.user.deleteMany({
      where: { id: { in: [host, booker, guest, other].map((u) => u.id) } },
    });
  });

  it("needs a session, and isn't taken for a booking id", async () => {
    expect((await list()).status).toBe(401);
    const res = await list(guest);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(res.headers["cache-control"]).toContain("no-store");
  });

  it("sends these fields and no others", async () => {
    const booking = await book("Party", 5);
    const row = await invite(booking.id, {
      inviteStatus: "accepted",
      respondedAt: new Date(),
    });
    const res = await list(guest);
    expect(res.body.data).toEqual([
      {
        attendeeId: row.id,
        bookingId: booking.id,
        state: "going",
        canAnswer: true,
        startAt: booking.startAt.toISOString(),
        endAt: booking.endAt.toISOString(),
        event: { name: `Party ${run}`, category: "other", photoUrl: null },
        place: { name: `Garden ${run}`, city: "Makati" },
        hostFirstName: "booker",
        respondedAt: row.respondedAt!.toISOString(),
      },
    ]);
    const text = JSON.stringify(res.body);
    for (const secret of [booker.email, "987654", STREET, "14.55", "121.02"]) {
      expect(text).not.toContain(secret);
    }
  });

  it("follows the invitation through its states", async () => {
    const booking = await book("Party", 5);
    const row = await invite(booking.id);
    const set = (data: Record<string, unknown>) =>
      prisma.bookingAttendee.update({ where: { id: row.id }, data });
    expect(await states(guest)).toEqual(["invited"]);
    await set({ inviteStatus: "declined" });
    expect(await states(guest)).toEqual(["declined"]);
    await set({ inviteStatus: "accepted" });
    expect(await states(guest)).toEqual(["going"]);
    await set({ checkedIn: true });
    const { data } = (await list(guest)).body;
    expect(data[0]).toMatchObject({ state: "checked_in", canAnswer: false });

    await prisma.event.update({
      where: { id: booking.eventId! },
      data: { eventStatus: "cancelled" },
    });
    expect(await states(guest)).toEqual(["cancelled"]);
  });

  it("can't be answered once it started, or when it's cancelled", async () => {
    await invite((await book("On now", -0.1)).id);
    await invite((await book("Off", 5, { status: "cancelled" })).id);
    const { data } = (await list(guest)).body;
    expect(data).toMatchObject([
      { state: "invited", canAnswer: false },
      { state: "cancelled", canAnswer: false },
    ]);
  });

  it("drops a guest taken off the list at once", async () => {
    const row = await invite((await book("Party", 5)).id);
    expect(await states(guest)).toHaveLength(1);
    await prisma.bookingAttendee.update({
      where: { id: row.id },
      data: { inviteStatus: "cancelled" },
    });
    expect(await states(guest)).toEqual([]);
  });

  it("says nothing before the invitation is sent", async () => {
    await invite((await book("Surprise", 5)).id, { invitedAt: null });
    expect(await states(guest)).toEqual([]);
  });

  it("has who joined a public event, and not the booker themselves", async () => {
    const booking = await book("Open house", 5);
    await invite(booking.id, {
      invitedAt: null,
      joinedAt: new Date(),
      inviteStatus: "accepted",
    });
    await invite(booking.id, { userId: booker.id, inviteStatus: "accepted" });
    const { data } = (await list(guest)).body;
    expect(data).toMatchObject([{ state: "going", canAnswer: false }]);
    expect(await states(booker)).toEqual([]);
    expect(await states(other)).toEqual([]);
  });

  it("shows a request for someone else's invitation, until it's settled", async () => {
    const booking = await book("Party", 5);
    const row = await invite(booking.id, {
      userId: null,
      email: guest.email,
      inviteStatus: "accepted",
    });
    const claim = await prisma.invitationClaim.create({
      data: { attendeeId: row.id, userId: other.id },
    });
    const asked = (await list(other)).body.data;
    expect(asked).toMatchObject([
      {
        attendeeId: null,
        bookingId: null,
        state: "awaiting_host",
        canAnswer: false,
        respondedAt: null,
      },
    ]);

    await prisma.invitationClaim.update({
      where: { id: claim.id },
      data: { status: "declined" },
    });
    const refused = (await list(other)).body.data;
    expect(refused).toMatchObject([{ state: "host_declined", place: null }]);
    expect(JSON.stringify(refused)).not.toContain("Garden");

    // The invited guest took it themselves.
    await prisma.bookingAttendee.update({
      where: { id: row.id },
      data: { userId: guest.id },
    });
    expect(await states(other)).toEqual([]);
    expect(await states(guest)).toEqual(["going"]);
  });

  it("has an approved request as the guest's own", async () => {
    const row = await invite((await book("Party", 5)).id, {
      userId: other.id,
      inviteStatus: "accepted",
    });
    await prisma.invitationClaim.create({
      data: { attendeeId: row.id, userId: other.id, status: "approved" },
    });
    const { data } = (await list(other)).body;
    expect(data).toMatchObject([{ state: "going", attendeeId: row.id }]);
  });

  it("sorts what's next first and what's past last, a page at a time", async () => {
    for (const [name, days] of [
      ["C", 9],
      ["A", 1],
      ["B", 4],
      ["Y", -9],
      ["Z", -2],
    ] as const) {
      await invite((await book(name, days)).id);
    }
    const names = async (query: string) => {
      const { body } = await list(guest, query);
      return {
        names: body.data.map((e: { event: { name: string } }) =>
          e.event.name.slice(0, 1),
        ),
        pagination: body.pagination,
      };
    };
    expect(await names("?limit=2")).toEqual({
      names: ["A", "B"],
      pagination: { page: 1, limit: 2, total: 3, totalPages: 2 },
    });
    expect((await names("?limit=2&page=2")).names).toEqual(["C"]);
    expect((await names("?when=past")).names).toEqual(["Z", "Y"]);
    for (const bad of ["?when=all", "?limit=51", "?page=0", "?userId=x"]) {
      expect((await list(guest, bad)).status).toBe(400);
    }
  });
});
