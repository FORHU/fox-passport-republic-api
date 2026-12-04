import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import type { BookingStatus, SystemRole } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import ReportsService from "../src/modules/reports/reports.service";

/**
 * Free public events (api#566): citizens find events others made public
 * (api#547) and join one, taking an open spot; the guest list plus open spots
 * never pass the booked guests.
 */
describe("public events (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let host: Person, owner: Person, joiner: Person, second: Person;
  let venueId: string, eventId: string, bookingId: string;
  const others: string[] = [];
  const DAY = 86_400_000;
  const startAt = new Date(Date.now() + 10 * DAY);
  const endAt = new Date(startAt.getTime() + 6 * 3_600_000);

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `public_${name.replace(/\s+/g, "_")}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const base = "/api/v1/bookings/public";
  const list = (u: Person) =>
    request(app).get(`${base}?limit=50`).set("Authorization", auth(u));
  const detail = (u: Person, id = bookingId) =>
    request(app).get(`${base}/${id}`).set("Authorization", auth(u));
  const join = (u: Person, id = bookingId) =>
    request(app).post(`${base}/${id}/join`).set("Authorization", auth(u));
  const leave = (u: Person, id = bookingId) =>
    request(app).delete(`${base}/${id}/join`).set("Authorization", auth(u));
  const listing = () =>
    prisma.bookingPublicListing.findUnique({ where: { bookingId } });
  const makePublic = (openSpots: number, id = bookingId) =>
    prisma.bookingPublicListing.upsert({
      where: { bookingId: id },
      create: {
        bookingId: id,
        name: `Rooftop party ${run}`,
        description: `Come along ${run}`,
        openSpots,
        // The venue owner agreed (api#578).
        agreedAt: new Date(),
      },
      update: { openSpots },
    });

  /** Another public booking on the same event, for what the list hides. */
  const otherBooking = async (status: BookingStatus, start: Date = startAt) => {
    const b = await prisma.booking.create({
      data: {
        eventId,
        userId: owner.id,
        guestCount: 4,
        totalAmount: 100,
        status,
        startAt: start,
        endAt: new Date(start.getTime() + 3_600_000),
      },
    });
    others.push(b.id);
    await makePublic(2, b.id);
    return b.id;
  };

  beforeAll(async () => {
    host = await makeUser("Venue Host");
    owner = await makeUser("Olga Owner");
    joiner = await makeUser("Jo Joiner Smith");
    second = await makeUser("Sam Second");
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: host.id,
          category: "indoor",
          name: `Public hall ${run}`,
          description: "d",
          capacity: 10,
          price: 1000,
          billingRate: "daily",
          address: "7 Secret Street",
          city: "Cebu City",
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
          name: `Public ${run}`,
          description: "d",
          eventCategory: "other",
          startAt,
          endAt,
          guestCount: 5,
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
          guestCount: 5,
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
    await prisma.bookingPublicListing.deleteMany({
      where: { bookingId: { in: [bookingId, ...others] } },
    });
    await prisma.booking.deleteMany({ where: { id: { in: others } } });
    others.length = 0;
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.booking.update({
      where: { id: bookingId },
      data: {
        status: "confirmed",
        startAt,
        guestCount: 5,
        isGuestListLocked: false,
      },
    });
    await prisma.event.update({
      where: { id: eventId },
      data: { eventStatus: "pending" },
    });
    await makePublic(3);
  });

  afterAll(async () => {
    delete process.env.PUBLIC_EVENTS;
    await prisma.bookingPublicListing.deleteMany({
      where: { booking: { eventId } },
    });
    await prisma.bookingAttendee.deleteMany({
      where: { booking: { eventId } },
    });
    await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.delete({ where: { id: eventId } });
    await prisma.venue.delete({ where: { id: venueId } });
    await prisma.user.deleteMany({
      where: { id: { in: [host.id, owner.id, joiner.id, second.id] } },
    });
  });

  describe("the list", () => {
    it("shows a public, paid, upcoming event with what anyone may see", async () => {
      await prisma.bookingAttendee.create({
        data: {
          bookingId,
          firstName: "Hidden",
          lastName: "Guest",
          email: `hidden_${run}@test.com`,
        },
      });
      const res = await list(joiner);
      expect(res.status).toBe(200);
      const item = res.body.data.find(
        (e: { id: string }) => e.id === bookingId,
      );
      expect(item).toEqual({
        id: bookingId,
        name: `Rooftop party ${run}`,
        description: `Come along ${run}`,
        startAt: startAt.toISOString(),
        endAt: endAt.toISOString(),
        placeName: `Public hall ${run}`,
        city: "Cebu City",
        spotsLeft: 3,
        hostFirstName: "Olga",
        houseRules: null,
        isPublic: true,
        photoUrl: null,
      });
      const body = JSON.stringify(res.body);
      expect(body).not.toContain("7 Secret Street");
      expect(body).not.toContain(`hidden_${run}`);
      expect(body).not.toContain("Hidden");
      expect(res.body.pagination).toMatchObject({ page: 1, limit: 50 });
    });

    it("leaves out private, unpaid, started, cancelled and full events", async () => {
      await prisma.bookingPublicListing.delete({ where: { bookingId } });
      const pending = await otherBooking("pending");
      const started = await otherBooking(
        "confirmed",
        new Date(Date.now() - 3_600_000),
      );
      const full = await otherBooking("confirmed");
      await makePublic(0, full);
      const ids = (await list(joiner)).body.data.map(
        (e: { id: string }) => e.id,
      );
      for (const hidden of [bookingId, pending, started, full]) {
        expect(ids).not.toContain(hidden);
      }

      await makePublic(3);
      await prisma.event.update({
        where: { id: eventId },
        data: { eventStatus: "cancelled" },
      });
      const afterCancel = (await list(joiner)).body.data.map(
        (e: { id: string }) => e.id,
      );
      expect(afterCancel).not.toContain(bookingId);
    });

    it("is empty, and nothing can be read or joined, with the setting off", async () => {
      process.env.PUBLIC_EVENTS = "false";
      const res = await list(joiner);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
      expect((await detail(joiner)).status).toBe(404);
      expect((await join(joiner)).status).toBe(404);
      expect((await leave(joiner)).status).toBe(404);
      expect(await listing()).toMatchObject({ openSpots: 3 });
    });

    it("refuses someone who isn't signed in", async () => {
      expect((await request(app).get(base)).status).toBe(401);
    });
  });

  describe("one event", () => {
    it("shows no address or ticket before joining", async () => {
      const res = await detail(joiner);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        id: bookingId,
        city: "Cebu City",
        spotsLeft: 3,
        joined: false,
        ticketCode: null,
        address: null,
      });
    });

    it("is not found once unlisted, except for someone who joined", async () => {
      await join(joiner);
      for (const data of [
        { status: "pending" as const },
        { startAt: new Date(Date.now() - 60_000) },
      ]) {
        await prisma.booking.update({ where: { id: bookingId }, data });
        expect((await detail(second)).status).toBe(404);
        const mine = await detail(joiner);
        expect(mine.status).toBe(200);
        expect(mine.body.data).toMatchObject({
          joined: true,
          address: "7 Secret Street",
        });
        await prisma.booking.update({
          where: { id: bookingId },
          data: { status: "confirmed", startAt },
        });
      }
      await prisma.event.update({
        where: { id: eventId },
        data: { eventStatus: "cancelled" },
      });
      expect((await detail(second)).status).toBe(404);
    });

    it("is not found when private", async () => {
      await prisma.bookingPublicListing.delete({ where: { bookingId } });
      expect((await detail(joiner)).status).toBe(404);
      expect((await join(joiner)).status).toBe(404);
    });

    it("takes the address from the event's Place before its venue", async () => {
      const place = await prisma.place.create({
        data: {
          creatorId: owner.id,
          name: `Beach ${run}`,
          city: "Lapu-Lapu",
          addressLine: "1 Shore Road",
          lat: 10.3,
          lng: 124,
        },
      });
      await prisma.event.update({
        where: { id: eventId },
        data: { placeId: place.id },
      });
      try {
        await join(joiner);
        expect((await detail(joiner)).body.data).toMatchObject({
          placeName: `Beach ${run}`,
          city: "Lapu-Lapu",
          address: "1 Shore Road",
        });
      } finally {
        await prisma.event.update({
          where: { id: eventId },
          data: { placeId: null },
        });
        await prisma.place.delete({ where: { id: place.id } });
      }
    });
  });

  describe("joining", () => {
    it("puts the citizen on the guest list with their own ticket and takes a spot", async () => {
      const res = await join(joiner);
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({
        joined: true,
        address: "7 Secret Street",
        spotsLeft: 2,
      });
      expect(res.body.data.ticketCode).toMatch(/^TKT-[0-9A-F]{8}$/);

      const guest = await prisma.bookingAttendee.findFirst({
        where: { bookingId, userId: joiner.id },
      });
      expect(guest).toMatchObject({
        firstName: "Jo",
        lastName: "Joiner Smith",
        email: null,
        inviteStatus: "accepted",
        isDraft: false,
        ticketCode: res.body.data.ticketCode,
      });
      expect(guest!.joinedAt).toBeInstanceOf(Date);
      expect(await listing()).toMatchObject({ openSpots: 2 });

      // Reading it again shows the same ticket and the address.
      expect((await detail(joiner)).body.data).toMatchObject({
        joined: true,
        ticketCode: res.body.data.ticketCode,
        address: "7 Secret Street",
      });
    });

    it("refuses the citizen who booked", async () => {
      const res = await join(owner);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("OWN_EVENT");
    });

    it("refuses someone already on the list, joined or invited by email", async () => {
      await join(joiner);
      const again = await join(joiner);
      expect(again.status).toBe(409);
      expect(again.body.code).toBe("ALREADY_JOINED");

      await prisma.bookingAttendee.create({
        data: {
          bookingId,
          firstName: "Sam",
          lastName: "Invited",
          email: second.email.toUpperCase(),
          invitedById: owner.id,
        },
      });
      const invited = await join(second);
      expect(invited.status).toBe(409);
      expect(invited.body.code).toBe("ALREADY_JOINED");
      expect(await listing()).toMatchObject({ openSpots: 2 });
    });

    it("refuses when no spot is left; a full event stays public", async () => {
      await makePublic(1);
      expect((await join(joiner)).status).toBe(201);
      const full = await join(second);
      expect(full.status).toBe(409);
      expect(full.body.code).toBe("EVENT_FULL");
      expect(await listing()).toMatchObject({ openSpots: 0 });
      expect((await detail(second)).body.data.spotsLeft).toBe(0);
    });

    it("refuses an event that started, is unpaid or was cancelled", async () => {
      await prisma.booking.update({
        where: { id: bookingId },
        data: { startAt: new Date(Date.now() - 60_000) },
      });
      expect((await join(joiner)).body.code).toBe("EVENT_CLOSED");

      await prisma.booking.update({
        where: { id: bookingId },
        data: { startAt, status: "pending" },
      });
      expect((await join(joiner)).body.code).toBe("EVENT_CLOSED");

      await prisma.booking.update({
        where: { id: bookingId },
        data: { status: "confirmed" },
      });
      await prisma.event.update({
        where: { id: eventId },
        data: { eventStatus: "cancelled" },
      });
      const res = await join(joiner);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("EVENT_CLOSED");
      expect(await listing()).toMatchObject({ openSpots: 3 });
    });

    it("never gives the last spot to two people at once", async () => {
      await makePublic(1);
      const results = await Promise.all([join(joiner), join(second)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(
        await prisma.bookingAttendee.count({
          where: { bookingId, joinedAt: { not: null } },
        }),
      ).toBe(1);
      expect(await listing()).toMatchObject({ openSpots: 0 });
    });

    it("keeps the guest list plus open spots within the booked guests", async () => {
      // 5 booked, 3 open: joining moves a place from open to the list.
      await join(joiner);
      const add = (n: string) =>
        request(app)
          .post(`/api/v1/bookings/${bookingId}/attendees`)
          .set("Authorization", auth(owner))
          .send({ firstName: n, lastName: "Friend" });
      expect((await add("A")).status).toBe(201);
      expect((await add("B")).status).toBe(201);
      const over = await add("C");
      expect(over.status).toBe(409);
      expect(over.body.code).toBe("GUEST_LIST_FULL");
    });

    it("shows a joined guest to the citizen who booked", async () => {
      await join(joiner);
      const res = await request(app)
        .get(`/api/v1/bookings/${bookingId}`)
        .set("Authorization", auth(owner));
      expect(res.status).toBe(200);
      expect(
        res.body.data.attendees.map((a: { userId: string }) => a.userId),
      ).toContain(joiner.id);
    });
  });

  describe("leaving", () => {
    it("takes the citizen off the list and gives the spot back", async () => {
      await join(joiner);
      const res = await leave(joiner);
      expect(res.status).toBe(200);
      expect(
        await prisma.bookingAttendee.count({
          where: { bookingId, userId: joiner.id },
        }),
      ).toBe(0);
      expect(await listing()).toMatchObject({ openSpots: 3 });
    });

    it("is not found for someone who didn't join, even an invited guest", async () => {
      await prisma.bookingAttendee.create({
        data: {
          bookingId,
          userId: second.id,
          firstName: "Sam",
          lastName: "Invited",
          invitedById: owner.id,
        },
      });
      expect((await leave(second)).status).toBe(404);
      expect((await leave(joiner)).status).toBe(404);
      expect(await listing()).toMatchObject({ openSpots: 3 });
    });

    it("refuses once the event has started", async () => {
      await join(joiner);
      await prisma.booking.update({
        where: { id: bookingId },
        data: { startAt: new Date(Date.now() - 60_000) },
      });
      const res = await leave(joiner);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("EVENT_CLOSED");
    });

    it("still works after the event turned private, with no spot to give back", async () => {
      await join(joiner);
      await prisma.bookingPublicListing.delete({ where: { bookingId } });
      expect((await leave(joiner)).status).toBe(200);
      expect(await listing()).toBeNull();
    });
  });

  describe("blocked people (api#592)", () => {
    const block = (blocker: Person, blocked: Person) =>
      prisma.block.create({
        data: { blockerId: blocker.id, blockedId: blocked.id },
      });
    const ids = async (u: Person) =>
      (await list(u)).body.data.map((e: { id: string }) => e.id);

    beforeEach(() =>
      prisma.block.deleteMany({
        where: { blockerId: { in: [owner.id, joiner.id] } },
      }),
    );
    afterAll(() =>
      prisma.block.deleteMany({
        where: { blockerId: { in: [owner.id, joiner.id] } },
      }),
    );

    it("hide the event from someone the citizen blocked", async () => {
      await block(owner, joiner);
      expect(await ids(joiner)).not.toContain(bookingId);
      expect(await ids(second)).toContain(bookingId);
      expect((await detail(joiner)).status).toBe(404);
      expect((await join(joiner)).status).toBe(404);
      expect((await listing())!.openSpots).toBe(3);
    });

    it("work the other way too", async () => {
      await block(joiner, owner);
      expect(await ids(joiner)).not.toContain(bookingId);
      expect((await join(joiner)).status).toBe(404);
    });

    it("leave someone who joined before the block their ticket", async () => {
      expect((await join(joiner)).status).toBe(201);
      await block(owner, joiner);
      const res = await detail(joiner);
      expect(res.status).toBe(200);
      expect(res.body.data.ticketCode).toBeTruthy();
    });
  });

  describe("a closed guest list (api#594)", () => {
    const lock = (isGuestListLocked: boolean) =>
      prisma.booking.update({
        where: { id: bookingId },
        data: { isGuestListLocked },
      });
    const ids = async (u: Person) =>
      (await list(u)).body.data.map((e: { id: string }) => e.id);

    it("takes nobody new, until the citizen opens it again", async () => {
      await lock(true);
      expect(await ids(second)).not.toContain(bookingId);
      expect((await detail(second)).status).toBe(404);
      const res = await join(second);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe("The host closed this event's guest list.");
      expect((await listing())!.openSpots).toBe(3);

      await lock(false);
      expect(await ids(second)).toContain(bookingId);
      expect((await join(second)).status).toBe(201);
    });

    it("keeps someone who joined before it closed, who can still leave", async () => {
      expect((await join(joiner)).status).toBe(201);
      await lock(true);
      const mine = await detail(joiner);
      expect(mine.status).toBe(200);
      expect(mine.body.data.joined).toBe(true);
      expect((await leave(joiner)).status).toBe(200);
    });
  });

  describe("photo, search, reports and who left (api#601)", () => {
    const files: string[] = [];
    let templateId: string | null = null;
    const photo = (data: object) =>
      prisma.file
        .create({
          data: {
            url: `https://cdn.test/${run}/${files.length}.jpg`,
            name: "p.jpg",
            type: "image/jpeg",
            ...data,
          },
        })
        .then((f) => {
          files.push(f.id);
          return f;
        });
    const search = (u: Person, query: string) =>
      request(app)
        .get(`${base}?limit=50&${query}`)
        .set("Authorization", auth(u));
    const ids = (res: { body: { data: { id: string }[] } }) =>
      res.body.data.map((e) => e.id);
    const report = (u: Person, body: object) =>
      request(app)
        .post("/api/v1/reports")
        .set("Authorization", auth(u))
        .send({ targetType: "event", targetId: bookingId, ...body });

    afterAll(async () => {
      await prisma.report.deleteMany({ where: { targetId: bookingId } });
      await prisma.publicEventDeparture.deleteMany({ where: { bookingId } });
      await prisma.event.update({
        where: { id: eventId },
        data: { templateId: null },
      });
      await prisma.file.deleteMany({ where: { id: { in: files } } });
      if (templateId) {
        await prisma.eventTemplate.delete({ where: { id: templateId } });
      }
    });

    it("shows the package's photo, else the venue's", async () => {
      expect((await detail(second)).body.data.photoUrl).toBeNull();
      const venuePhoto = await photo({ venueId });
      // A deleted or private file is never shown.
      await photo({ venueId, isPrivate: true });
      const listed = (await list(second)).body.data.find(
        (e: { id: string }) => e.id === bookingId,
      );
      expect(listed.photoUrl).toBe(venuePhoto.url);

      templateId = (
        await prisma.eventTemplate.create({
          data: {
            ownerId: host.id,
            name: `Package ${run}`,
            description: "d",
            category: "social",
          },
        })
      ).id;
      const packagePhoto = await photo({ templateId });
      await prisma.event.update({
        where: { id: eventId },
        data: { templateId },
      });
      expect((await detail(second)).body.data.photoUrl).toBe(packagePhoto.url);
      await prisma.event.update({
        where: { id: eventId },
        data: { templateId: null },
      });
    });

    it("finds events by words, city and date", async () => {
      expect(
        ids(
          await search(
            second,
            `q=${("ROOFTOP PARTY " + run).replace(/ /g, "+")}`,
          ),
        ),
      ).toContain(bookingId);
      expect(ids(await search(second, `q=nothing-like-${run}`))).not.toContain(
        bookingId,
      );
      expect(ids(await search(second, "city=cebu+city"))).toContain(bookingId);
      expect(ids(await search(second, "city=Davao+City"))).not.toContain(
        bookingId,
      );
      const day = startAt.toISOString().slice(0, 10);
      // `to` is a whole day: an event later that day still counts.
      expect(ids(await search(second, `from=${day}&to=${day}`))).toContain(
        bookingId,
      );
      const after = new Date(startAt.getTime() + 2 * DAY)
        .toISOString()
        .slice(0, 10);
      expect(ids(await search(second, `from=${after}`))).not.toContain(
        bookingId,
      );
      expect((await search(second, `from=${after}&to=${day}`)).status).toBe(
        400,
      );
    });

    it("takes a report on a public event, into the admin queue", async () => {
      const res = await report(second, { reason: "misleading" });
      expect(res.status).toBe(201);
      const { rows, counts } = await ReportsService.getAdminReports(
        1,
        50,
        "event",
      );
      const mine = rows.find((r) => r.id === res.body.data.id);
      expect(mine?.target).toMatchObject({
        id: bookingId,
        name: `Rooftop party ${run}`,
        host: { id: owner.id },
      });
      expect(counts.event).toBeGreaterThanOrEqual(1);

      const own = await report(owner, { reason: "spam" });
      expect(own.status).toBe(400);
      expect(own.body.message).toBe("You cannot report your own event");

      // Private, and they never joined: there's nothing for them to report.
      await prisma.bookingPublicListing.delete({ where: { bookingId } });
      expect((await report(second, { reason: "spam" })).status).toBe(404);
    });

    it("counts who left for the host, but not who the host took off", async () => {
      await prisma.publicEventDeparture.deleteMany({ where: { bookingId } });
      const visibility = () =>
        request(app)
          .get(`/api/v1/bookings/${bookingId}/visibility`)
          .set("Authorization", auth(owner));
      expect((await visibility()).body.data.leftCount).toBe(0);

      expect((await join(joiner)).status).toBe(201);
      expect((await leave(joiner)).status).toBe(200);

      // Asked whether they still go after it turned private, and said no.
      expect((await join(second)).status).toBe(201);
      await prisma.bookingAttendee.updateMany({
        where: { bookingId, userId: second.id },
        data: { askedToStayAt: new Date() },
      });
      const answer = await request(app)
        .post(`${base}/${bookingId}/answer`)
        .set("Authorization", auth(second))
        .send({ stay: false });
      expect(answer.status).toBe(200);

      const rows = await prisma.publicEventDeparture.findMany({
        where: { bookingId },
        orderBy: { leftAt: "asc" },
      });
      expect(rows.map((r) => [r.userId, r.afterTurnedPrivate])).toEqual([
        [joiner.id, false],
        [second.id, true],
      ]);
      expect((await visibility()).body.data.leftCount).toBe(2);
    });
  });
});
