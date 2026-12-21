import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import type { SystemRole } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import { bookingCache } from "../src/utils/cache-namespaces";

/** A booking's ticket and payment id are for the citizen who booked (#552). */
describe("a booking's ticket (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let owner: Person, host: Person, door: Person, sales: Person, mayor: Person;
  let guest: Person, admin: Person;
  let eventId: string, bookingId: string, venueId: string;
  const TICKET = `BKG-T${run}`;
  const PAYMENT = `pi_secret_${run}`;
  const GUEST_TICKET = `TKT-G${run}`;
  const GUEST_EMAIL = `guest_secret_${run}@test.com`;
  const startAt = new Date(Date.now() + 3 * 3_600_000);
  const endAt = new Date(startAt.getTime() + 6 * 3_600_000);

  const makeUser = (name: string, systemRole: SystemRole = "user") =>
    prisma.user.create({
      data: {
        email: `ticket_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
        systemRole,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const get = (u: Person, path: string) =>
    request(app).get(`/api/v1${path}`).set("Authorization", auth(u));
  const patch = (u: Person, path: string, body: object) =>
    request(app)
      .patch(`/api/v1${path}`)
      .set("Authorization", auth(u))
      .send(body);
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
  const expectNoSecrets = (body: unknown, label: string) => {
    const text = JSON.stringify(body);
    for (const s of [TICKET, PAYMENT, GUEST_TICKET, GUEST_EMAIL]) {
      expect(text.includes(s), `${label}: ${s}`).toBe(false);
    }
  };

  beforeAll(async () => {
    owner = await makeUser("owner");
    host = await makeUser("host");
    door = await makeUser("door");
    sales = await makeUser("sales");
    mayor = await makeUser("mayor");
    guest = await makeUser("guest");
    admin = await makeUser("admin", "admin");
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: mayor.id,
          category: "indoor",
          name: `Ticket hall ${run}`,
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
          name: `Ticket ${run}`,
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
          ticketCode: TICKET,
          stripePaymentId: PAYMENT,
          isGuestListLocked: true,
          attendees: {
            create: [
              {
                firstName: "Mika",
                lastName: "Santos",
                email: GUEST_EMAIL,
                ticketCode: GUEST_TICKET,
              },
              { firstName: "Gael", lastName: "Guest", userId: guest.id },
            ],
          },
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
    await prisma.booking.update({
      where: { id: bookingId },
      data: {
        status: "confirmed",
        checkedIn: false,
        totalAmount: 100,
        stripePaymentId: PAYMENT,
      },
    });
    await prisma.bookingAttendee.updateMany({
      where: { bookingId },
      data: { checkedIn: false },
    });
    await bookingCache.invalidateAll();
  });

  afterAll(async () => {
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
          in: [owner, host, door, sales, mayor, guest, admin].map((u) => u.id),
        },
      },
    });
  });

  it("reaches the citizen who booked, and admins", async () => {
    for (const u of [owner, admin]) {
      const one = await get(u, `/bookings/${bookingId}`);
      expect(one.body.data).toMatchObject({
        ticketCode: TICKET,
        stripePaymentId: PAYMENT,
      });
      const event = await get(u, `/event-requests/${eventId}`);
      expect(event.status).toBe(200);
      expect(JSON.stringify(event.body)).toContain(TICKET);
    }
    for (const path of ["/bookings", "/bookings/upcoming"]) {
      const list = await get(owner, path);
      expect(JSON.stringify(list.body), path).toContain(TICKET);
    }
    const listed = await get(admin, `/bookings?eventId=${eventId}`);
    expect(JSON.stringify(listed.body)).toContain(TICKET);
  });

  it("does not expose guest ticket codes before payment or after cancellation", async () => {
    for (const status of ["pending", "cancelled"] as const) {
      await prisma.booking.update({
        where: { id: bookingId },
        data: { status },
      });
      await bookingCache.invalidateAll();
      for (const u of [owner, admin]) {
        const detail = await get(u, `/bookings/${bookingId}`);
        expect(detail.status).toBe(200);
        expect(detail.body.data.ticketCode).toBeNull();
        expect(JSON.stringify(detail.body)).not.toContain(GUEST_TICKET);
        const list = await get(u, `/bookings?eventId=${eventId}`);
        expect(JSON.stringify(list.body)).not.toContain(GUEST_TICKET);
      }
      const persisted = await prisma.bookingAttendee.findFirstOrThrow({
        where: { bookingId, ticketCode: GUEST_TICKET },
      });
      expect(persisted.ticketCode).toBe(GUEST_TICKET);
    }
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "confirmed" },
    });
    await bookingCache.invalidateAll();
  });

  it("activates tickets for a confirmed zero-cost booking without a payment", async () => {
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "confirmed", totalAmount: 0, stripePaymentId: null },
    });
    await bookingCache.invalidateAll();
    const res = await get(owner, `/bookings/${bookingId}`);
    expect(res.status).toBe(200);
    expect(res.body.data.ticketCode).toBe(TICKET);
    expect(JSON.stringify(res.body)).toContain(GUEST_TICKET);
  });

  it("reaches no one else who can open the booking", async () => {
    for (const u of [host, door, sales, mayor, guest]) {
      const res = await get(u, `/bookings/${bookingId}`);
      expect(res.status).toBe(200);
      expect(res.body.data.ticketCode).toBeNull();
      expect(res.body.data.stripePaymentId ?? null).toBeNull();
      expectNoSecrets(res.body, u.email);
    }
  });

  it("reaches no one else who lists it", async () => {
    for (const u of [host, sales, mayor]) {
      const res = await get(u, `/bookings?eventId=${eventId}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain(bookingId);
      expectNoSecrets(res.body, u.email);
    }
  });

  it("reaches no one else through the event", async () => {
    for (const u of [host, sales]) {
      const res = await get(u, `/event-requests/${eventId}`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).toContain(bookingId);
      expectNoSecrets(res.body, u.email);
    }
  });

  it("one person's list never becomes another's", async () => {
    const path = `/bookings?eventId=${eventId}`;
    expectNoSecrets((await get(host, path)).body, "first");
    expect(JSON.stringify((await get(admin, path)).body)).toContain(TICKET);
    expectNoSecrets((await get(host, path)).body, "again");
  });

  it("is no longer something a list can be searched by", async () => {
    const res = await get(owner, `/bookings?ticketCode=${TICKET}`);
    expect(res.status).toBe(200);
    // The filter is ignored: the owner's own list answers, as without it.
    expect(JSON.stringify(res.body)).toContain(bookingId);
    const other = await get(host, `/bookings?ticketCode=${TICKET}`);
    expect(JSON.stringify(other.body)).not.toContain(TICKET);
  });

  it("is not in what checking in answers, and checking in still works", async () => {
    const code = { ticketCode: TICKET };
    expect((await patch(guest, "/bookings/check-in", code)).status).toBe(403);
    const res = await patch(door, "/bookings/check-in", code);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id: bookingId,
      status: "completed",
      checkedIn: true,
    });
    expect(res.body.payoutTriggered).toBe(true);
    expectNoSecrets(res.body, "check-in");
    const again = await patch(door, "/bookings/check-in", code);
    expect(again.status).toBe(200);
    expect(again.body.payoutTriggered).toBe(false);
    expectNoSecrets(again.body, "again");
  });

  it("checking in a guest answers with that guest, without contacts", async () => {
    const res = await patch(host, "/bookings/attendees/check-in", {
      ticketCode: GUEST_TICKET,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      bookingId,
      firstName: "Mika",
      checkedIn: true,
    });
    expectNoSecrets(res.body, "guest check-in");
  });

  it("is not in the answer when the host changes the booking", async () => {
    const status = await patch(host, `/bookings/${bookingId}/status`, {
      status: "active",
    });
    expect(status.status).toBe(200);
    expectNoSecrets(status.body, "status");

    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "pending" },
    });
    await bookingCache.invalidateAll();
    const decline = await request(app)
      .post(`/api/v1/bookings/${bookingId}/decline`)
      .set("Authorization", auth(host))
      .send({});
    expect(decline.status).toBe(200);
    expectNoSecrets(decline.body, "decline");
  });
});
