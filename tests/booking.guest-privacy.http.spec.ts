import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import request from "supertest";
import type { InviteStatus } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import { bookingCache } from "../src/utils/cache-namespaces";

/**
 * An invited guest reads the event they are invited to, never what the booker
 * paid, who the booker is beyond a name, or the Suppliers' terms (api#842).
 */
describe("what an invited guest gets of a booking (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string };
  let booker: Person, host: Person, mayor: Person, guest: Person;
  let friend: Person, stranger: Person;
  let eventId: string, bookingId: string, venueId: string;
  const startAt = new Date(Date.now() + 10 * 86_400_000);
  const endAt = new Date(startAt.getTime() + 6 * 3_600_000);

  /** Values that appear nowhere else, so finding one is a leak. */
  const SECRET = {
    total: 77123,
    items: 66123,
    supplier: 55123,
    note: `note-${run}`,
    brief: `brief-${run}`,
    payment: `pi_paid_${run}`,
    openPayment: `pi_open_${run}`,
    policy: `policy-${run}`,
    review: `review-${run}`,
  };

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `priv_${name}_${run}@test.com`,
        password: "pw",
        name: `${name} ${run}`,
        isEmailVerified: true,
      },
      select: { id: true, email: true },
    });
  const get = (u: Person, path = `/bookings/${bookingId}`) =>
    request(app)
      .get(`/api/v1${path}`)
      .set("Authorization", `Bearer ${createTestToken(u.id, u.email)}`);
  const set = async (inviteStatus: InviteStatus) => {
    await prisma.bookingAttendee.updateMany({
      where: { bookingId, userId: guest.id },
      data: { inviteStatus },
    });
    await bookingCache.invalidateAll();
  };
  const leaks = (data: unknown) => {
    const text = JSON.stringify(data);
    return [
      ...Object.values(SECRET).map(String),
      booker.email,
      friend.email,
      "+639170000009",
    ].filter((secret) => text.includes(secret));
  };

  beforeAll(async () => {
    [booker, host, mayor, guest, friend, stranger] = await Promise.all(
      ["booker", "host", "mayor", "guest", "friend", "stranger"].map(makeUser),
    );
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: mayor.id,
          category: "indoor",
          name: `Privacy hall ${run}`,
          description: "d",
          capacity: 10,
          price: 1000,
          billingRate: "daily",
          address: "1 Test Street",
          city: "Manila",
          country: "Philippines",
          status: "available",
        },
      })
    ).id;
    eventId = (
      await prisma.event.create({
        data: {
          clientId: booker.id,
          organizerId: host.id,
          name: `Privacy ${run}`,
          description: SECRET.brief,
          eventCategory: "other",
          startAt,
          endAt,
          guestCount: 5,
          totalAmount: SECRET.total,
          itemsTotal: SECRET.items,
        },
      })
    ).id;
    bookingId = (
      await prisma.booking.create({
        data: {
          eventId,
          userId: booker.id,
          guestCount: 5,
          totalAmount: SECRET.total,
          stripePaymentId: SECRET.payment,
          openPaymentIntentId: SECRET.openPayment,
          cancellationPolicySnapshot: { name: SECRET.policy, rules: [] },
          supplierWithdrawalPriceReview: { reason: SECRET.review },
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
        providerId: mayor.id,
        agreedPrice: SECRET.supplier,
        declineReason: "other",
        declineNote: SECRET.note,
        status: "approved",
      },
    });
    await prisma.bookingAttendee.createMany({
      data: [
        {
          bookingId,
          firstName: "Gael",
          lastName: "Guest",
          email: guest.email,
          userId: guest.id,
        },
        {
          bookingId,
          firstName: "Fri",
          lastName: "End",
          email: friend.email,
          phone: "+639170000009",
          userId: friend.id,
        },
      ],
    });
  });

  beforeEach(() => set("accepted"));

  afterAll(async () => {
    await prisma.appointment.deleteMany({ where: { eventId } });
    await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.venue.deleteMany({ where: { id: venueId } });
    await prisma.user.deleteMany({
      where: { email: { endsWith: `_${run}@test.com` } },
    });
  });

  it("sends the event, where it is and their own entry", async () => {
    const { status, body } = await get(guest);
    expect(status).toBe(200);
    expect(body.data).toMatchObject({
      id: bookingId,
      status: "confirmed",
      guestCount: 5,
      attendeeCount: 2,
      user: { id: booker.id, name: `booker ${run}` },
      event: { name: `Privacy ${run}`, host: { id: host.id } },
      venue: { name: `Privacy hall ${run}`, address: "1 Test Street" },
      attendees: [{ firstName: "Gael", inviteStatus: "accepted" }],
    });
  });

  it.each(["accepted", "pending", "declined"] as const)(
    "sends a guest who %s nothing about money, the booker or the Suppliers",
    async (answer) => {
      await set(answer);
      const { status, body } = await get(guest);
      expect(status).toBe(200);
      expect(leaks(body)).toEqual([]);
    },
  );

  // Adding a field here is a decision about what strangers to the booking may
  // read, so it has to be made on purpose.
  it("sends these fields and no others", async () => {
    const { data } = (await get(guest)).body;
    const keys = (o: object) => Object.keys(o).sort();
    expect(keys(data)).toEqual([
      "attendeeCount",
      "attendees",
      "doorTeam",
      "endAt",
      "event",
      "eventId",
      "guestCount",
      "id",
      "isGuestListLocked",
      "startAt",
      "status",
      "ticketCode",
      "user",
      "userId",
      "venue",
    ]);
    expect(keys(data.user)).toEqual(["id", "name"]);
    expect(keys(data.event)).toEqual([
      "endAt",
      "eventCategory",
      "eventStatus",
      "host",
      "id",
      "name",
      "place",
      "placeId",
      "startAt",
      "targetCity",
      "targetCountry",
      "targetState",
    ]);
    // Filled per viewer by the private Place rule (api#840); this event is
    // at a venue, so there is none.
    expect(data.event.place).toBeNull();
    expect(keys(data.venue)).toEqual([
      "address",
      "city",
      "country",
      "id",
      "lat",
      "lng",
      "name",
      "state",
    ]);
  });

  it("doesn't say which venue before the booking is confirmed", async () => {
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "pending" },
    });
    await bookingCache.invalidateAll();
    expect((await get(guest)).body.data.venue).toBeNull();
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "confirmed" },
    });
  });

  it("is not found for a guest taken off the list, and a stranger", async () => {
    await set("cancelled");
    expect((await get(guest)).status).toBe(404);
    expect((await get(stranger)).status).toBe(404);
  });

  it("keeps the booker's and the host's views, from the same cache", async () => {
    await get(guest);
    const own = (await get(booker)).body.data;
    expect(own.user.email).toBe(booker.email);
    expect(Number(own.totalAmount)).toBe(SECRET.total);
    expect(Number((await get(host)).body.data.totalAmount)).toBe(SECRET.total);
    expect(leaks((await get(guest)).body)).toEqual([]);
  });

  it("keeps the team's view for a guest who also works on the event", async () => {
    await prisma.appointment.create({
      data: {
        eventId,
        userId: guest.id,
        kind: "organizer",
        status: "active",
        permissions: ["event:view-sales"],
        appointedById: host.id,
      },
    });
    const { data } = (await get(guest)).body;
    expect(Number(data.totalAmount)).toBe(SECRET.total);
    expect(data.attendees).toHaveLength(1);
    await prisma.appointment.deleteMany({ where: { eventId } });
  });

  it("gives a guest no other way to read it", async () => {
    for (const path of [
      `/payments/booking/${bookingId}`,
      `/event-transactions/booking/${bookingId}/replacement`,
      `/event-transactions/proposals?bookingId=${bookingId}&include=reschedule`,
      `/event-transactions/event/${eventId}`,
      `/bookings/${bookingId}/supplier-withdrawal-price-review`,
      `/bookings/${bookingId}/visibility`,
      `/bookings/user/${booker.id}`,
      `/bookings?userId=${booker.id}`,
      `/bookings/upcoming`,
      `/booking-edit-requests?bookingKind=booking&bookingId=${bookingId}`,
      `/events?organizerId=${host.id}`,
    ]) {
      const { body } = await get(guest, path);
      expect([path, leaks(body)]).toEqual([path, []]);
    }
  });

  describe("the door and the Venue's staff", () => {
    const appoint = (
      target: { eventId: string } | { venueId: string },
      permissions: string[],
      kind: "organizer" | "check_in_helper" = "organizer",
    ) =>
      prisma.appointment.create({
        data: {
          ...target,
          userId: stranger.id,
          kind,
          status: "active",
          permissions,
          appointedById: host.id,
        },
      });
    const lock = async (isGuestListLocked: boolean) => {
      await prisma.booking.update({
        where: { id: bookingId },
        data: { isGuestListLocked },
      });
      await bookingCache.invalidateAll();
    };
    afterEach(async () => {
      await prisma.appointment.deleteMany({ where: { userId: stranger.id } });
      await lock(false);
    });

    it("gives a Check-in Helper the event and the list, not the money", async () => {
      await appoint({ eventId }, ["booking:check-in"], "check_in_helper");
      await lock(true);
      const { status, body } = await get(stranger);
      expect(status).toBe(200);
      expect(body.data.event.name).toBe(`Privacy ${run}`);
      expect(body.data.user).toEqual({
        id: booker.id,
        name: `booker ${run}`,
      });
      expect(
        body.data.attendees.map((a: { firstName: string }) => a.firstName),
      ).toHaveLength(2);
      expect(leaks(body)).toEqual([]);
    });

    it("gives a Venue's staff the booking, and its Mayor their own price", async () => {
      await appoint({ venueId }, ["venue:view-bookings"]);
      const staff = (await get(stranger)).body;
      expect(staff.data.venueTransactions).toHaveLength(1);
      expect(leaks(staff)).toEqual([]);

      const own = (await get(mayor)).body;
      expect(Number(own.data.venueTransactions[0].agreedPrice)).toBe(
        SECRET.supplier,
      );
      expect(leaks(own)).toEqual([String(SECRET.supplier)]);
    });

    it("keeps the money out of a Venue's list, and in the host's", async () => {
      const path = `/bookings?eventId=${eventId}&limit=20`;
      const row = async (u: Person) =>
        (await get(u, path)).body.data.find(
          (b: { id: string }) => b.id === bookingId,
        );
      expect(leaks(await row(mayor))).toEqual([]);
      expect((await row(mayor)).event.name).toBe(`Privacy ${run}`);
      for (const u of [host, booker]) {
        expect(Number((await row(u)).totalAmount)).toBe(SECRET.total);
      }
    });

    it("answers a helper's old ticket scan without the money", async () => {
      await appoint({ eventId }, ["booking:check-in"], "check_in_helper");
      const now = Date.now();
      await prisma.booking.update({
        where: { id: bookingId },
        data: {
          ticketCode: `FOX-${run}`,
          status: "completed",
          startAt: new Date(now - 3_600_000),
          endAt: new Date(now + 3_600_000),
        },
      });
      const res = await request(app)
        .patch("/api/v1/bookings/check-in")
        .set(
          "Authorization",
          `Bearer ${createTestToken(stranger.id, stranger.email)}`,
        )
        .send({ ticketCode: `FOX-${run}` });
      expect(res.status).toBe(200);
      expect(res.body.data.id).toBe(bookingId);
      expect(leaks(res.body)).toEqual([]);
      await prisma.booking.update({
        where: { id: bookingId },
        data: { status: "confirmed", startAt, endAt },
      });
    });
  });

  // api#821: between the Event Foxer and that Supplier (api#476).
  describe("why a Supplier declined", () => {
    const line = async (u: Person, path?: string) => {
      const { status, body } = await get(u, path);
      expect(status).toBe(200);
      expect(body.data.venueTransactions).toHaveLength(1);
      return body.data.venueTransactions[0];
    };

    it.each(["booking", "event request"])(
      "is for the event's host and an admin, on the %s",
      async (read) => {
        const path =
          read === "booking" ? undefined : `/event-requests/${eventId}`;
        const makeAdmin = (systemRole: "admin" | "user") =>
          prisma.user.update({
            where: { id: stranger.id },
            data: { systemRole },
          });

        const theirs = await line(booker, path);
        expect(theirs).not.toHaveProperty("declineReason");
        expect(theirs).not.toHaveProperty("declineNote");
        // The rest of the line is still the booker's to read.
        expect(Number(theirs.agreedPrice)).toBe(SECRET.supplier);

        const answer = { declineReason: "other", declineNote: SECRET.note };
        expect(await line(host, path)).toMatchObject(answer);
        await makeAdmin("admin");
        try {
          const { status, body } = await request(app)
            .get(`/api/v1${path ?? `/bookings/${bookingId}`}`)
            .set(
              "Authorization",
              `Bearer ${createTestToken(stranger.id, stranger.email, [], "admin")}`,
            );
          expect(status).toBe(200);
          expect(body.data.venueTransactions[0]).toMatchObject(answer);
        } finally {
          await makeAdmin("user");
        }
      },
    );

    it("stays out of the view of a team member who sees the sales", async () => {
      await prisma.appointment.create({
        data: {
          eventId,
          userId: stranger.id,
          appointedById: host.id,
          kind: "organizer",
          status: "active",
          permissions: ["event:view-sales"],
        },
      });
      try {
        const theirs = await line(stranger);
        expect(Number(theirs.agreedPrice)).toBe(SECRET.supplier);
        expect(theirs).not.toHaveProperty("declineNote");
      } finally {
        await prisma.appointment.deleteMany({ where: { userId: stranger.id } });
      }
    });
  });
});
