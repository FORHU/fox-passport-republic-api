import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import type { SystemRole } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import BookingVisibilityRepo from "../src/modules/booking-visibility/booking-visibility.repository";
import BookingEditRequestSvc from "../src/modules/booking-edit-request/booking-edit-request.service";

/** A booked event is private unless the citizen who booked says so (#547). */
describe("booking visibility (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let host: Person, owner: Person, other: Person, admin: Person;
  let eventId: string, bookingId: string, venueId: string;
  const startAt = new Date(Date.now() + 10 * 86_400_000);
  const listing = {
    name: `Secret night ${run}`,
    description: `Hidden words ${run}`,
    openSpots: 3,
  };
  const open = { visibility: "public", ...listing };

  const makeUser = (name: string, systemRole: "user" | "admin" = "user") =>
    prisma.user.create({
      data: {
        email: `visibility_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
        systemRole,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const url = () => `/api/v1/bookings/${bookingId}/visibility`;
  const get = (u: Person | null) => {
    const req = request(app).get(url());
    if (u) req.set("Authorization", auth(u));
    return req;
  };
  const put = (u: Person | null, body: object) => {
    const req = request(app).put(url());
    if (u) req.set("Authorization", auth(u));
    return req.send(body);
  };
  const addGuest = (n: string) =>
    request(app)
      .post(`/api/v1/bookings/${bookingId}/attendees`)
      .set("Authorization", auth(owner))
      .send({ firstName: n, lastName: "Guest" });
  const stored = () =>
    prisma.bookingPublicListing.findUnique({ where: { bookingId } });
  const guests = (n: number) =>
    prisma.bookingAttendee.createMany({
      data: Array.from({ length: n }, (_, i) => ({
        bookingId,
        firstName: `G${i}`,
        lastName: "Guest",
      })),
    });

  beforeAll(async () => {
    host = await makeUser("host");
    owner = await makeUser("owner");
    other = await makeUser("other");
    admin = await makeUser("admin", "admin");
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: host.id,
          category: "indoor",
          name: `Visibility hall ${run}`,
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
          clientId: owner.id,
          organizerId: host.id,
          name: `Visibility ${run}`,
          description: "d",
          eventCategory: "other",
          startAt,
          endAt: new Date(startAt.getTime() + 6 * 3_600_000),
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
          endAt: new Date(startAt.getTime() + 6 * 3_600_000),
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
    await prisma.bookingPublicListing.deleteMany({ where: { bookingId } });
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.bookingEditRequest.deleteMany({ where: { bookingId } });
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "confirmed", startAt, guestCount: 5 },
    });
  });

  afterAll(async () => {
    await prisma.bookingEditRequest.deleteMany({ where: { bookingId } });
    await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.venue.deleteMany({ where: { id: venueId } });
    await prisma.user.deleteMany({
      where: { id: { in: [host, owner, other, admin].map((u) => u.id) } },
    });
  });

  it("is private until the citizen says otherwise", async () => {
    const res = await get(owner);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      visibility: "private",
      name: null,
      description: null,
      openSpots: 0,
      maxOpenSpots: 5,
      leftCount: 0,
    });
  });

  it("stores, changes and takes back the choice", async () => {
    const res = await put(owner, { ...open, name: `  ${listing.name} ` });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ ...open, maxOpenSpots: 5, leftCount: 0 });
    expect((await get(owner)).body.data).toEqual({
      ...open,
      maxOpenSpots: 5,
      leftCount: 0,
    });

    await put(owner, { ...open, openSpots: 1 });
    expect((await stored())?.openSpots).toBe(1);

    expect((await put(owner, { visibility: "private" })).status).toBe(200);
    expect(await stored()).toBeNull();
    expect((await get(owner)).body.data.visibility).toBe("private");
  });

  it("is the citizen's alone: not the host's, an admin's or a stranger's", async () => {
    await put(owner, open);
    for (const u of [host, other, admin]) {
      expect((await get(u)).status).toBe(404);
      expect((await put(u, { visibility: "private" })).status).toBe(404);
    }
    expect((await get(null)).status).toBe(401);
    expect((await put(null, open)).status).toBe(401);
    expect(await stored()).not.toBeNull();
  });

  it("refuses an incomplete or impossible choice", async () => {
    for (const body of [
      {},
      { visibility: "friends" },
      { visibility: "public" },
      { ...open, name: "  " },
      { ...open, name: "x".repeat(101) },
      { ...open, description: " " },
      { ...open, description: "x".repeat(1001) },
      { ...open, openSpots: 0 },
      { ...open, openSpots: 1.5 },
      { visibility: "private", openSpots: 2 },
    ]) {
      expect((await put(owner, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await stored()).toBeNull();
  });

  it("guests and open spots never go over the booked guests", async () => {
    await guests(2);
    const tooMany = await put(owner, { ...open, openSpots: 4 });
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.code).toBe("TOO_MANY_OPEN_SPOTS");

    const res = await put(owner, { ...open, openSpots: 3 });
    expect(res.body.data.maxOpenSpots).toBe(3);

    const full = await addGuest("C");
    expect(full.status).toBe(409);
    expect(full.body.code).toBe("GUEST_LIST_FULL");
    expect(full.body.message).toContain("open to the public");

    await put(owner, { ...open, openSpots: 2 });
    expect((await addGuest("C")).status).toBe(201);
  });

  it("holds when guests and spots are added at the same moment", async () => {
    await guests(2);
    const [spots, guest] = await Promise.all([
      put(owner, { ...open, openSpots: 3 }),
      addGuest("C"),
    ]);
    expect([spots.status, guest.status].filter((s) => s === 409)).toHaveLength(
      1,
    );
    const taken =
      (await prisma.bookingAttendee.count({ where: { bookingId } })) +
      ((await stored())?.openSpots ?? 0);
    expect(taken).toBeLessThanOrEqual(5);
  });

  it("says so when the guest list takes every place", async () => {
    await guests(5);
    const res = await put(owner, { ...open, openSpots: 1 });
    expect(res.status).toBe(409);
    expect(res.body.message).toContain("takes every place");
  });

  it("can't be changed once the booking ended or started", async () => {
    for (const status of ["cancelled", "completed", "active"] as const) {
      await prisma.booking.update({
        where: { id: bookingId },
        data: { status },
      });
      expect((await put(owner, open)).status, status).toBe(409);
    }
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "confirmed", startAt: new Date(Date.now() - 1000) },
    });
    expect((await put(owner, open)).status).toBe(409);
    expect((await get(owner)).status).toBe(200);
  });

  describe("booking for fewer guests", () => {
    it("is refused while the list and open spots need the places", async () => {
      await guests(2);
      await put(owner, { ...open, openSpots: 2 });
      await expect(
        BookingEditRequestSvc.create({
          bookingKind: "booking",
          bookingId,
          requestedById: owner.id,
          proposedGuestCount: 3,
        }),
      ).rejects.toThrow("take 4 places");
    });

    const fit = async (guestCount: number) => {
      await prisma.$transaction(async (tx) => {
        await tx.booking.update({
          where: { id: bookingId },
          data: { guestCount },
        });
        await BookingVisibilityRepo.fitToGuests(tx, bookingId);
      });
    };

    it("lowers the open spots, or makes it private when none fit", async () => {
      await guests(2);
      await put(owner, { ...open, openSpots: 3 });
      await fit(4);
      expect((await stored())?.openSpots).toBe(2);
      await fit(5);
      expect((await stored())?.openSpots).toBe(2);
      await fit(2);
      expect(await stored()).toBeNull();
    });
  });

  it("shows up nowhere else, for anyone", async () => {
    await put(owner, open);
    const paths = [
      `/api/v1/bookings/${bookingId}`,
      "/api/v1/bookings",
      "/api/v1/bookings/upcoming",
      `/api/v1/bookings/user/${owner.id}`,
      `/api/v1/event-requests/${eventId}`,
      "/api/v1/event-requests/my",
      "/api/v1/event-requests",
      "/api/v1/event-templates/browse",
      "/api/v1/bids/open-slots",
      `/api/v1/search?q=${encodeURIComponent(listing.name)}`,
      `/api/v1/users/profile/${owner.id}`,
      "/api/v1/feed",
    ];
    for (const path of paths) {
      const statuses: number[] = [];
      for (const u of [null, owner, host, admin]) {
        const req = request(app).get(path);
        if (u) req.set("Authorization", auth(u));
        const res = await req;
        statuses.push(res.status);
        const text = JSON.stringify(res.body);
        expect(text.includes("publicListing"), path).toBe(false);
        expect(text.includes(listing.description), path).toBe(false);
      }
      // Really asked: someone got an answer, not only "not found".
      expect(statuses, path).toContain(200);
    }
  });

  // 0 is allowed since api#566: a full event (every spot joined) stays
  // public. The citizen still has to open at least one (Joi, above).
  it("the database refuses fewer than zero open spots", async () => {
    await expect(
      prisma.bookingPublicListing.create({
        data: { bookingId, name: "n", description: "d", openSpots: -1 },
      }),
    ).rejects.toThrow("openSpots_check");
  });
});
