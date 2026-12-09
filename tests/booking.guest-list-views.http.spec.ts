import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import type { SystemRole } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import { bookingCache } from "../src/utils/cache-namespaces";

/** Who sees a booking's guest list, and closing and reopening it (#550). */
describe("guest list views (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let owner: Person, host: Person, door: Person, sales: Person, mayor: Person;
  let guest: Person, stranger: Person, admin: Person;
  let eventId: string, bookingId: string, venueId: string;
  const startAt = new Date(Date.now() + 10 * 86_400_000);
  const endAt = new Date(startAt.getTime() + 6 * 3_600_000);

  const makeUser = (name: string, systemRole: SystemRole = "user") =>
    prisma.user.create({
      data: {
        email: `views_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
        systemRole,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const read = async (u: Person) => {
    const res = await request(app)
      .get(`/api/v1/bookings/${bookingId}`)
      .set("Authorization", auth(u));
    return { status: res.status, data: res.body.data };
  };
  const act = (u: Person, action: "finalize" | "reopen-guests") =>
    request(app)
      .post(`/api/v1/bookings/${bookingId}/${action}`)
      .set("Authorization", auth(u));
  const addGuest = () =>
    request(app)
      .post(`/api/v1/bookings/${bookingId}/attendees`)
      .set("Authorization", auth(owner))
      .send({ firstName: "Late", lastName: "Guest" });
  const set = async (data: object) => {
    await prisma.booking.update({ where: { id: bookingId }, data });
    await bookingCache.invalidateAll();
  };
  const isLocked = async () =>
    (await prisma.booking.findUniqueOrThrow({ where: { id: bookingId } }))
      .isGuestListLocked;
  const drafts = () =>
    prisma.bookingAttendee.count({ where: { bookingId, isDraft: true } });
  const appoint = (userId: string, permissions: string[]) =>
    prisma.appointment.create({
      data: {
        eventId,
        userId,
        kind: "organizer",
        status: "active",
        permissions,
        appointedById: host.id,
      },
    });

  /** What must never reach anyone but the citizen, an admin or that guest. */
  const secrets = [
    `mika_${run}@test.com`,
    "+639170000001",
    `TKT-M${run}`,
    `TKT-G${run}`,
  ];
  const keys = (rows: object[]) => [
    ...new Set(rows.flatMap((r) => Object.keys(r))),
  ];
  const DOOR_KEYS = [
    "id",
    "firstName",
    "lastName",
    "inviteStatus",
    "checkedIn",
  ];

  beforeAll(async () => {
    owner = await makeUser("owner");
    host = await makeUser("host");
    door = await makeUser("door");
    sales = await makeUser("sales");
    mayor = await makeUser("mayor");
    guest = await makeUser("guest");
    stranger = await makeUser("stranger");
    admin = await makeUser("admin", "admin");
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: mayor.id,
          category: "indoor",
          name: `Views hall ${run}`,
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
          name: `Views ${run}`,
          description: "d",
          eventCategory: "other",
          startAt,
          endAt,
          guestCount: 5,
          totalAmount: 100,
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
        providerId: mayor.id,
        agreedPrice: 100,
        status: "approved",
      },
    });
    await appoint(door.id, ["booking:check-in"]);
    await appoint(sales.id, ["event:view-sales"]);
  });

  beforeEach(async () => {
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.bookingAttendee.createMany({
      data: [
        {
          bookingId,
          firstName: "Mika",
          lastName: "Santos",
          email: secrets[0],
          phone: secrets[1],
          ticketCode: secrets[2],
        },
        {
          bookingId,
          firstName: "Gael",
          lastName: "Guest",
          email: guest.email,
          userId: guest.id,
          ticketCode: secrets[3],
        },
      ],
    });
    await set({ isGuestListLocked: false, status: "confirmed", startAt });
  });

  afterAll(async () => {
    // Checking a guest in settles the booking, which pays the host and venue.
    await prisma.payout.deleteMany({
      where: { providerId: { in: [host.id, mayor.id] } },
    });
    await prisma.passportStamp.deleteMany({ where: { bookingId } });
    await prisma.appointment.deleteMany({ where: { eventId } });
    await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.venue.deleteMany({ where: { id: venueId } });
    await prisma.user.deleteMany({
      where: {
        id: {
          in: [owner, host, door, sales, mayor, guest, stranger, admin].map(
            (u) => u.id,
          ),
        },
      },
    });
  });

  it("the citizen who booked and an admin see the whole list", async () => {
    for (const locked of [false, true]) {
      await set({ isGuestListLocked: locked });
      for (const u of [owner, admin]) {
        const { data } = await read(u);
        expect(data.attendees).toHaveLength(2);
        expect(data.attendeeCount).toBe(2);
        const text = JSON.stringify(data.attendees);
        for (const s of secrets) expect(text).toContain(s);
      }
    }
  });

  it("a guest sees only their own entry", async () => {
    for (const locked of [false, true]) {
      await set({ isGuestListLocked: locked });
      const { data } = await read(guest);
      expect(data.attendeeCount).toBe(2);
      expect(data.attendees).toHaveLength(1);
      expect(data.attendees[0]).toMatchObject({
        firstName: "Gael",
        ticketCode: secrets[3],
      });
      const text = JSON.stringify(data);
      for (const s of secrets.slice(0, 3)) expect(text).not.toContain(s);
    }
  });

  it("on a closed list, whoever checks guests in sees names, no contacts or codes", async () => {
    await set({ isGuestListLocked: true });
    for (const u of [host, door]) {
      const { data } = await read(u);
      expect(data.attendees.map((a: any) => a.firstName).sort()).toEqual([
        "Gael",
        "Mika",
      ]);
      expect(keys(data.attendees).sort()).toEqual([...DOOR_KEYS].sort());
      const text = JSON.stringify(data.attendees);
      for (const s of secrets) expect(text).not.toContain(s);
      expect(text).not.toContain(guest.email);
    }
  });

  it("on an open list they see nobody, and that it is open", async () => {
    for (const u of [host, door]) {
      const { data } = await read(u);
      expect(data.attendees).toEqual([]);
      expect(data.isGuestListLocked).toBe(false);
    }
  });

  it("others who can open the booking see only how many", async () => {
    for (const locked of [false, true]) {
      await set({ isGuestListLocked: locked });
      for (const u of [sales, mayor]) {
        const { status, data } = await read(u);
        expect(status).toBe(200);
        expect(data.attendees).toEqual([]);
        expect(data.attendeeCount).toBe(2);
      }
    }
    expect((await read(stranger)).status).toBe(404);
  });

  it("a host who is also a guest sees the names and their own entry once", async () => {
    await set({ isGuestListLocked: true });
    await prisma.bookingAttendee.create({
      data: {
        bookingId,
        firstName: "Host",
        lastName: "Guest",
        userId: host.id,
        ticketCode: `TKT-H${run}`,
      },
    });
    await bookingCache.invalidateAll();
    const { data } = await read(host);
    expect(data.attendees).toHaveLength(3);
    const own = data.attendees.filter((a: any) => a.firstName === "Host");
    expect(own).toHaveLength(1);
    expect(own[0].ticketCode).toBe(`TKT-H${run}`);
  });

  it("one person's view never becomes another's", async () => {
    await set({ isGuestListLocked: true });
    await read(sales);
    expect((await read(owner)).data.attendees[0].email).toBeTruthy();
    await read(owner);
    expect((await read(sales)).data.attendees).toEqual([]);
  });

  describe("closing and reopening", () => {
    it("the citizen closes, and reopens, and can then add again", async () => {
      expect((await act(owner, "finalize")).status).toBe(200);
      expect(await isLocked()).toBe(true);
      expect(await drafts()).toBe(0);
      expect((await read(host)).data.attendees).toHaveLength(2);
      expect((await addGuest()).status).toBe(409);

      expect((await act(owner, "reopen-guests")).status).toBe(200);
      expect(await isLocked()).toBe(false);
      expect(await drafts()).toBe(2);
      expect((await read(host)).data.attendees).toEqual([]);
      expect((await addGuest()).status).toBe(201);
    });

    it("doing either twice changes nothing", async () => {
      for (const [action, locked] of [
        ["finalize", true],
        ["finalize", true],
        ["reopen-guests", false],
        ["reopen-guests", false],
      ] as const) {
        expect((await act(owner, action)).status).toBe(200);
        expect(await isLocked()).toBe(locked);
      }
    });

    it("is the citizen's alone", async () => {
      for (const u of [host, door, guest, stranger, admin]) {
        expect((await act(u, "finalize")).status).toBe(403);
      }
      await set({ isGuestListLocked: true });
      for (const u of [host, door, guest, stranger, admin]) {
        expect((await act(u, "reopen-guests")).status).toBe(403);
      }
      expect(await isLocked()).toBe(true);
    });

    it("is refused once the booking ended or started", async () => {
      for (const status of ["cancelled", "completed", "active"] as const) {
        await set({ status });
        expect((await act(owner, "finalize")).status).toBe(409);
        expect((await act(owner, "reopen-guests")).status).toBe(409);
      }
      await set({ status: "confirmed", startAt: new Date(Date.now() - 1000) });
      expect((await act(owner, "finalize")).status).toBe(409);
      expect((await act(owner, "reopen-guests")).status).toBe(409);
    });

    it("a missing booking is not found", async () => {
      const res = await request(app)
        .post("/api/v1/bookings/none/reopen-guests")
        .set("Authorization", auth(owner));
      expect(res.status).toBe(404);
    });
  });

  describe("checking a guest in by personal code", () => {
    const HOUR = 3_600_000;
    // The guest who has an account (Gael) is checked in by their own code.
    const scan = async (u: Person) =>
      request(app)
        .patch("/api/v1/bookings/check-in/person")
        .set("Authorization", auth(u))
        .send({
          personalCode: (
            await prisma.user.findUniqueOrThrow({
              where: { id: guest.id },
              select: { personalCode: true },
            })
          ).personalCode,
          eventId,
        });
    /** The booking on now, as `status`, starting `fromNow` ms away. */
    const onAt = (fromNow: number, status = "confirmed") =>
      set({
        status,
        startAt: new Date(Date.now() + fromNow),
        endAt: new Date(Date.now() + fromNow + 6 * HOUR),
      });

    afterAll(() => set({ status: "confirmed", startAt, endAt }));

    it("lets the door team in once, on the night", async () => {
      await set({ isGuestListLocked: true });
      await onAt(-HOUR);
      expect((await scan(stranger)).status).toBe(403);
      expect((await scan(door)).status).toBe(200);
      expect((await scan(door)).status).toBe(409);
    });

    it("refuses a cancelled or unpaid booking's guests", async () => {
      await onAt(-HOUR, "cancelled");
      const cancelled = await scan(door);
      expect(cancelled.status).toBe(409);
      expect(cancelled.body.message).toBe("This booking was cancelled.");
      await onAt(-HOUR, "pending");
      expect((await scan(door)).status).toBe(409);
      await onAt(-HOUR, "disputed");
      expect((await scan(door)).status).toBe(409);
    });

    it("lets a checked-in booking's guests in too", async () => {
      // Checking the booking in at the door completes it first.
      await onAt(-HOUR, "completed");
      expect((await scan(door)).status).toBe(200);
    });

    it("refuses an early code on another day", async () => {
      await onAt(13 * HOUR);
      const early = await scan(door);
      expect(early.status).toBe(409);
      expect(early.body.message).toBe(
        "It's too early to check guests in for this event.",
      );
      // 11 hours before it starts: the door is open.
      await onAt(11 * HOUR);
      expect((await scan(door)).status).toBe(200);
    });

    it("refuses a code after the event is over", async () => {
      // Ended 13 hours ago.
      await onAt(-19 * HOUR);
      const late = await scan(door);
      expect(late.status).toBe(409);
      expect(late.body.message).toBe("This event is over.");
      expect(
        (await prisma.bookingAttendee.findFirst({ where: { bookingId } }))!
          .checkedIn,
      ).toBe(false);
    });
  });
});
