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
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import BookingSvc from "../src/modules/booking/booking.service";

/** Who may change a booking's guest list and answer its invitations (#540). */
describe("booking guest list (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string };
  let host: Person, owner: Person, guest: Person, unverified: Person;
  let other: Person;
  let eventId: string, bookingId: string;

  const makeUser = (name: string, isEmailVerified = true) =>
    prisma.user.create({
      data: {
        email: `guestlist_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified,
      },
      select: { id: true, email: true },
    });
  const auth = (u: Person) => `Bearer ${createTestToken(u.id, u.email)}`;
  const person = (n: string, email?: string) => ({
    firstName: n,
    lastName: "Guest",
    ...(email ? { email } : {}),
  });
  const add = (u: Person | null, body: object) => {
    const req = request(app).post(`/api/v1/bookings/${bookingId}/attendees`);
    if (u) req.set("Authorization", auth(u));
    return req.send(body);
  };
  const addMany = (u: Person, attendees: object[]) =>
    request(app)
      .put(`/api/v1/bookings/${bookingId}/attendees`)
      .set("Authorization", auth(u))
      .send({ attendees });
  const respond = (key: string, u: Person | null, status = "accepted") => {
    const req = request(app).patch(`/api/v1/bookings/attendees/${key}/respond`);
    if (u) req.set("Authorization", auth(u));
    return req.send({ status });
  };
  const list = () => prisma.bookingAttendee.findMany({ where: { bookingId } });
  const makeGuest = (data: { email?: string; userId?: string } = {}) =>
    prisma.bookingAttendee.create({
      data: {
        bookingId,
        firstName: "A",
        lastName: "Guest",
        ticketCode: `TKT-${Math.random().toString(16).slice(2, 10)}`,
        ...data,
      },
    });
  const reload = (id: string) =>
    prisma.bookingAttendee.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    host = await makeUser("host");
    owner = await makeUser("owner");
    guest = await makeUser("guest");
    other = await makeUser("other");
    unverified = await makeUser("unverified", false);
    const startAt = new Date(Date.now() + 10 * 86_400_000);
    const endAt = new Date(startAt.getTime() + 6 * 3_600_000);
    eventId = (
      await prisma.event.create({
        data: {
          clientId: owner.id,
          organizerId: host.id,
          name: `Guest list ${run}`,
          description: "d",
          eventCategory: "other",
          startAt,
          endAt,
          guestCount: 3,
          totalAmount: 100,
        },
      })
    ).id;
    bookingId = (
      await prisma.booking.create({
        data: {
          eventId,
          userId: owner.id,
          guestCount: 3,
          totalAmount: 100,
          startAt,
          endAt,
        },
      })
    ).id;
  });

  beforeEach(async () => {
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.booking.update({
      where: { id: bookingId },
      data: { isGuestListLocked: false },
    });
  });

  afterAll(async () => {
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.user.deleteMany({
      where: {
        id: { in: [host, owner, guest, other, unverified].map((u) => u.id) },
      },
    });
  });

  describe("adding", () => {
    it("lets the citizen who booked add one guest, or several", async () => {
      const first = await add(owner, person("A"));
      expect(first.status).toBe(201);
      expect(first.body.data.ticketCode).toBeNull();
      expect((await reload(first.body.data.id)).ticketCode).toBeNull();
      const res = await addMany(owner, [person("B"), person("C")]);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
      expect(
        res.body.data.every(
          (a: { ticketCode: string | null }) => a.ticketCode === null,
        ),
      ).toBe(true);
      expect((await list()).every((a) => a.invitedById === owner.id)).toBe(
        true,
      );
    });

    it("gives guests on a confirmed zero-cost booking no ticket code", async () => {
      await prisma.booking.update({
        where: { id: bookingId },
        data: { status: "confirmed", totalAmount: 0 },
      });
      const res = await add(owner, person("Free guest"));
      expect(res.status).toBe(201);
      expect(res.body.data.ticketCode).toBeNull();
      expect((await reload(res.body.data.id)).ticketCode).toBeNull();
    });

    it("refuses anyone else, the host included", async () => {
      // api#899: a stranger is told the booking doesn't exist; anyone who
      // can see it is still told no.
      expect((await add(host, person("A"))).status).toBe(403);
      expect((await addMany(host, [person("A")])).status).toBe(403);
      expect((await add(other, person("A"))).status).toBe(404);
      expect((await addMany(other, [person("A")])).status).toBe(404);
      expect((await add(null, person("A"))).status).toBe(401);
      expect(await list()).toHaveLength(0);
    });

    it("stops at the booked guest count, adding none of a batch that is too big", async () => {
      const tooMany = await addMany(
        owner,
        ["A", "B", "C", "D"].map((n) => person(n)),
      );
      expect(tooMany.status).toBe(409);
      expect(tooMany.body.code).toBe("GUEST_LIST_FULL");
      expect(await list()).toHaveLength(0);

      await addMany(
        owner,
        ["A", "B", "C"].map((n) => person(n)),
      );
      expect((await add(owner, person("D"))).status).toBe(409);
      expect(await list()).toHaveLength(3);
    });

    it("gives the last place to one of two requests at once", async () => {
      await addMany(owner, [person("A"), person("B")]);
      const both = await Promise.all([
        add(owner, person("C")),
        add(owner, person("D")),
      ]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await list()).toHaveLength(3);
    });

    it("refuses an email twice, whatever its case, and a locked list", async () => {
      await add(owner, person("A", `x_${run}@test.com`));
      expect((await add(owner, person("B", `X_${run}@TEST.com`))).status).toBe(
        409,
      );
      const twice = `y_${run}@test.com`;
      expect(
        (await addMany(owner, [person("B", twice), person("C", twice)])).status,
      ).toBe(409);
      await prisma.booking.update({
        where: { id: bookingId },
        data: { isGuestListLocked: true },
      });
      expect((await add(owner, person("B"))).status).toBe(409);
      expect(await list()).toHaveLength(1);
    });

    it("refuses a new booking with more people than it is for", async () => {
      await expect(
        BookingSvc.createBooking(
          {
            userId: owner.id,
            eventId,
            guestCount: 1,
            attendees: [person("A"), person("B")],
          },
          { venueChecked: true },
        ),
      ).rejects.toMatchObject({ status: 400, code: "GUEST_LIST_FULL" });
    });
  });

  it("removes a guest for the citizen who booked only", async () => {
    const a = await makeGuest();
    const remove = (u: Person) =>
      request(app)
        .delete(`/api/v1/bookings/attendees/${a.id}`)
        .set("Authorization", auth(u));
    // api#899: a stranger can't tell the guest exists.
    expect((await remove(other)).status).toBe(404);
    expect((await remove(owner)).status).toBe(200);
    expect(await list()).toHaveLength(0);
  });

  describe("removing someone who joined a public event (api#590)", () => {
    const remove = (id: string) =>
      request(app)
        .delete(`/api/v1/bookings/attendees/${id}`)
        .set("Authorization", auth(owner));
    const spots = async () =>
      (await prisma.bookingPublicListing.findUnique({ where: { bookingId } }))
        ?.openSpots;

    beforeEach(async () => {
      await prisma.notification.deleteMany({ where: { userId: guest.id } });
      await prisma.bookingPublicListing.upsert({
        where: { bookingId },
        create: {
          bookingId,
          name: "Open night",
          description: "d",
          openSpots: 1,
        },
        update: { openSpots: 1 },
      });
    });
    afterAll(async () => {
      await prisma.bookingPublicListing.deleteMany({ where: { bookingId } });
      await prisma.notification.deleteMany({ where: { userId: guest.id } });
    });

    it("gives their spot back and tells them", async () => {
      const joined = await prisma.bookingAttendee.create({
        data: {
          bookingId,
          firstName: "Joined",
          lastName: "Person",
          userId: guest.id,
          isDraft: false,
          inviteStatus: "accepted",
          joinedAt: new Date(),
          ticketCode: `TKT-J${run}`,
        },
      });
      expect((await remove(joined.id)).status).toBe(200);
      expect(await spots()).toBe(2);
      // The notice is sent without holding up the removal: wait for it.
      const note = await vi.waitFor(async () => {
        const [row] = await prisma.notification.findMany({
          where: { userId: guest.id, type: "PUBLIC_EVENT_REMOVED" },
        });
        expect(row).toBeDefined();
        return row;
      });
      expect(note.message).toContain(`Guest list ${run}`);
      expect(note.message).toContain("your ticket no longer works");
    });

    it("leaves the open spots alone for an invited guest", async () => {
      const invited = await makeGuest({ userId: guest.id });
      expect((await remove(invited.id)).status).toBe(200);
      expect(await spots()).toBe(1);
      expect(
        await prisma.notification.count({
          where: { userId: guest.id, type: "PUBLIC_EVENT_REMOVED" },
        }),
      ).toBe(0);
    });
  });

  it("keeps the guest list once the event has started", async () => {
    const a = await makeGuest();
    const { startAt } = await prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
    });
    await prisma.booking.update({
      where: { id: bookingId },
      data: { startAt: new Date(Date.now() - 60_000) },
    });
    try {
      const res = await request(app)
        .delete(`/api/v1/bookings/attendees/${a.id}`)
        .set("Authorization", auth(owner));
      expect(res.status).toBe(409);
      expect(await list()).toHaveLength(1);
    } finally {
      await prisma.booking.update({
        where: { id: bookingId },
        data: { startAt },
      });
    }
  });

  describe("answering", () => {
    it("by id: refuses a signed-out caller, others and an unverified email", async () => {
      const a = await makeGuest({ email: unverified.email });
      expect((await respond(a.id, null)).status).toBe(401);
      for (const u of [other, owner, unverified]) {
        expect((await respond(a.id, u)).status).toBe(404);
      }
      expect(await reload(a.id)).toMatchObject({
        inviteStatus: "pending",
        userId: null,
      });
    });

    it("by id: the invited email's account answers and is linked", async () => {
      const a = await makeGuest({ email: guest.email.toUpperCase() });
      expect((await respond(a.id, guest)).status).toBe(200);
      expect(await reload(a.id)).toMatchObject({
        inviteStatus: "accepted",
        userId: guest.id,
      });
      expect((await respond(a.id, other, "declined")).status).toBe(404);
      expect((await reload(a.id)).inviteStatus).toBe("accepted");
    });

    // The ticket code is the door ticket; the invitation link answers now
    // (api#569, tests/booking.invitations.http.spec.ts).
    it("the ticket code no longer answers, signed in or not", async () => {
      const a = await makeGuest({ email: guest.email });
      expect((await respond(a.ticketCode!, null)).status).toBe(401);
      for (const u of [other, guest]) {
        expect((await respond(a.ticketCode!, u)).status).toBe(404);
      }
      expect(await reload(a.id)).toMatchObject({
        inviteStatus: "pending",
        userId: null,
      });
    });

    it("records when the guest answered", async () => {
      const a = await makeGuest({ userId: guest.id });
      expect((await respond(a.id, guest, "declined")).status).toBe(200);
      const after = await reload(a.id);
      expect(after.inviteStatus).toBe("declined");
      expect(after.respondedAt).toBeInstanceOf(Date);
    });
  });
});
