import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  afterEach,
  vi,
} from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import { hashToken } from "../src/modules/invitation/invitation.service";

/** Door check-in by a citizen's personal code (api#605). */
describe("door check-in by personal code (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; personalCode: string };
  let host: Person, otherHost: Person, booker: Person, guest: Person;
  let joiner: Person, stranger: Person, booker2: Person;
  const eventIds: string[] = [];
  const hour = 3_600_000;

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `door_${name}_${run}@test.com`,
        password: "pw",
        name: `${name} Person`,
        isEmailVerified: true,
      },
      select: { id: true, email: true, personalCode: true },
    });
  const auth = (u: Person) => `Bearer ${createTestToken(u.id, u.email)}`;

  /** An event run by `organizer` and one booking on it by `by`. */
  const makeEvent = async (opts: {
    by: Person;
    organizer?: Person;
    startsInHours?: number;
    status?: "pending" | "confirmed" | "cancelled";
  }) => {
    const startAt = new Date(Date.now() + (opts.startsInHours ?? -1) * hour);
    const endAt = new Date(startAt.getTime() + 4 * hour);
    const event = await prisma.event.create({
      data: {
        clientId: opts.by.id,
        organizerId: (opts.organizer ?? host).id,
        name: `Door party ${run}`,
        description: "d",
        eventCategory: "other",
        startAt,
        endAt,
        guestCount: 5,
        totalAmount: 100,
      },
    });
    eventIds.push(event.id);
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: opts.by.id,
        guestCount: 5,
        totalAmount: 100,
        startAt,
        endAt,
        status: opts.status ?? "confirmed",
      },
    });
    return { eventId: event.id, bookingId: booking.id };
  };
  const addGuest = (bookingId: string, u: Person, data = {}) =>
    prisma.bookingAttendee.create({
      data: {
        bookingId,
        userId: u.id,
        firstName: "G",
        lastName: "Guest",
        isDraft: false,
        ...data,
      },
    });
  const scan = (
    staff: Person,
    code: string,
    eventId?: string,
    changeAnswer?: boolean,
  ) =>
    request(app)
      .patch("/api/v1/bookings/check-in/person")
      .set("Authorization", auth(staff))
      .send({
        personalCode: code,
        ...(eventId ? { eventId } : {}),
        ...(changeAnswer ? { changeAnswer } : {}),
      });

  beforeAll(async () => {
    host = await makeUser("host");
    otherHost = await makeUser("otherhost");
    booker = await makeUser("booker");
    booker2 = await makeUser("booker2");
    guest = await makeUser("guest");
    joiner = await makeUser("joiner");
    stranger = await makeUser("stranger");
  });

  // Each test starts with no events, so one test's open event is never another's.
  const clearEvents = async () => {
    // Notices from a scan arrive a moment after it; let them land, then clear.
    await new Promise((r) => setTimeout(r, 100));
    await prisma.notification.deleteMany({
      where: {
        userId: { in: [guest, joiner, stranger, booker].map((u) => u.id) },
      },
    });
    await prisma.booking.deleteMany({ where: { eventId: { in: eventIds } } });
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    eventIds.length = 0;
  };
  afterEach(clearEvents);

  afterAll(async () => {
    await clearEvents();
    await prisma.user.deleteMany({
      where: {
        id: {
          in: [host, otherHost, booker, booker2, guest, joiner, stranger].map(
            (u) => u.id,
          ),
        },
      },
    });
  });

  it("checks an invited guest in by their code, accepts a pending invitation and counts the booking as attended", async () => {
    const { eventId, bookingId } = await makeEvent({ by: booker });
    const row = await addGuest(bookingId, guest, { inviteStatus: "pending" });

    const res = await scan(host, guest.personalCode);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("checked_in");
    expect(res.body.data.role).toBe("guest");
    expect(res.body.data.event.id).toBe(eventId);

    const after = await prisma.bookingAttendee.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(after.checkedIn).toBe(true);
    expect(after.inviteStatus).toBe("accepted");
    expect(after.respondedAt).not.toBeNull();
    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
    });
    expect(booking.status).toBe("completed");
    expect(booking.checkedIn).toBe(true);
  });

  it("stamps the guest's passport at the door (api#571)", async () => {
    const { eventId, bookingId } = await makeEvent({ by: booker });
    const place = await prisma.place.create({
      data: {
        creatorId: host.id,
        name: `Door garden ${run}`,
        city: "Cebu City",
        addressLine: "1 Lane",
        lat: 10.3,
        lng: 123.9,
      },
    });
    await prisma.event.update({
      where: { id: eventId },
      data: { placeId: place.id },
    });
    const row = await addGuest(bookingId, guest);

    await scan(host, guest.personalCode);

    expect(
      await prisma.passportStamp.findUnique({ where: { attendeeId: row.id } }),
    ).toMatchObject({ eventId, forGuest: true });
    await clearEvents();
    await prisma.place.delete({ where: { id: place.id } });
  });

  it("stops a guest who declined at the entrance, without checking them in", async () => {
    const { eventId, bookingId } = await makeEvent({ by: booker });
    const row = await addGuest(bookingId, guest, { inviteStatus: "declined" });

    const res = await scan(host, guest.personalCode);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("declined");
    expect(res.body.data.event.id).toBe(eventId);

    const after = await prisma.bookingAttendee.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(after.checkedIn).toBe(false);
    expect(after.inviteStatus).toBe("declined");
    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
    });
    // Nobody is in, so the booking is not attended and nothing is paid out.
    expect(booking.status).toBe("confirmed");
    expect(booking.checkedIn).toBe(false);
  });

  it("checks a declined guest in, and accepts, once they change their answer at the door", async () => {
    const { bookingId } = await makeEvent({ by: booker });
    const row = await addGuest(bookingId, guest, { inviteStatus: "declined" });

    const res = await scan(host, guest.personalCode, undefined, true);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("checked_in");
    const after = await prisma.bookingAttendee.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(after.checkedIn).toBe(true);
    expect(after.inviteStatus).toBe("accepted");
    expect(after.respondedAt).not.toBeNull();
  });

  it("does not let changeAnswer skip the other rules", async () => {
    const { eventId, bookingId } = await makeEvent({
      by: booker,
      status: "pending",
    });
    await addGuest(bookingId, guest, { inviteStatus: "declined" });
    const res = await scan(host, guest.personalCode, eventId, true);
    expect(res.status).toBe(409);
  });

  it("does not need to ask a guest who accepted or never answered", async () => {
    const { bookingId } = await makeEvent({ by: booker });
    await addGuest(bookingId, guest, { inviteStatus: "accepted" });
    const res = await scan(host, guest.personalCode);
    expect(res.body.data.status).toBe("checked_in");
  });

  it("lets a person in once only", async () => {
    const { bookingId } = await makeEvent({ by: booker2 });
    await addGuest(bookingId, joiner);
    expect((await scan(host, joiner.personalCode)).status).toBe(200);
    const again = await scan(host, joiner.personalCode);
    expect(again.status).toBe(409);
  });

  it("checks the citizen who booked in too, once, even after a guest came first", async () => {
    const { bookingId } = await makeEvent({ by: stranger });
    await addGuest(bookingId, guest);
    expect((await scan(host, guest.personalCode)).status).toBe(200);

    const first = await scan(host, stranger.personalCode);
    expect(first.status).toBe(200);
    expect(first.body.data.role).toBe("booker");
    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
    });
    expect(booking.bookerCheckedInAt).not.toBeNull();
    expect((await scan(host, stranger.personalCode)).status).toBe(409);
  });

  it("lets only one of several scans at the same moment through", async () => {
    const { bookingId } = await makeEvent({ by: booker2 });
    await addGuest(bookingId, joiner);
    const all = await Promise.all(
      [1, 2, 3, 4].map(() => scan(host, joiner.personalCode)),
    );
    expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409, 409]);
  });

  it("says the booker is already in after their booking code was scanned", async () => {
    const { bookingId } = await makeEvent({ by: stranger });
    // Bookings made before api#632 still carry a code that checks in.
    const ticketCode = `BKG-OLD${bookingId.slice(0, 6).toUpperCase()}`;
    await prisma.booking.update({
      where: { id: bookingId },
      data: { ticketCode },
    });
    const old = await request(app)
      .patch("/api/v1/bookings/check-in")
      .set("Authorization", auth(host))
      .send({ ticketCode });
    expect(old.status).toBe(200);
    expect((await scan(host, stranger.personalCode)).status).toBe(409);
  });

  it("finds someone who joined a free event by their code", async () => {
    const { bookingId } = await makeEvent({ by: booker });
    await addGuest(bookingId, joiner, { joinedAt: new Date() });
    const res = await scan(host, joiner.personalCode);
    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe("guest");
  });

  it("answers 'Not on an event here today' for someone with no open event here", async () => {
    const res = await scan(host, stranger.personalCode);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_ON_AN_EVENT");
    expect(res.body.message).toBe("Not on an event here today");
  });

  it("does not look at events the staff member may not check in", async () => {
    const { bookingId } = await makeEvent({ by: booker, organizer: otherHost });
    await addGuest(bookingId, guest);
    const res = await scan(host, guest.personalCode);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_ON_AN_EVENT");
  });

  it("refuses staff who may not check in on the event they name", async () => {
    const { eventId, bookingId } = await makeEvent({
      by: booker,
      organizer: otherHost,
    });
    await addGuest(bookingId, guest);
    const res = await scan(host, guest.personalCode, eventId);
    expect(res.status).toBe(403);
  });

  it("lists both events when a person is on two at once, then checks in at the one picked", async () => {
    const a = await makeEvent({ by: booker });
    const b = await makeEvent({ by: booker2 });
    await addGuest(a.bookingId, guest);
    await addGuest(b.bookingId, guest);

    const res = await scan(host, guest.personalCode);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("choose");
    expect(
      res.body.data.choices.map((c: { eventId: string }) => c.eventId),
    ).toEqual(expect.arrayContaining([a.eventId, b.eventId]));
    expect(res.body.data.choices).toHaveLength(2);
    // Choosing didn't check anyone in.
    expect(
      await prisma.bookingAttendee.count({
        where: {
          userId: guest.id,
          checkedIn: true,
          bookingId: { in: [a.bookingId, b.bookingId] },
        },
      }),
    ).toBe(0);

    const picked = await scan(host, guest.personalCode, b.eventId);
    expect(picked.status).toBe(200);
    expect(picked.body.data.event.id).toBe(b.eventId);
  });

  it("refuses someone who is not on the named event's list", async () => {
    const { eventId } = await makeEvent({ by: booker });
    const res = await scan(host, stranger.personalCode, eventId);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("NOT_ON_THE_LIST");
  });

  it("applies the booking rules: unpaid, cancelled and too early are refused", async () => {
    const unpaid = await makeEvent({ by: booker, status: "pending" });
    await addGuest(unpaid.bookingId, guest);
    expect((await scan(host, guest.personalCode, unpaid.eventId)).status).toBe(
      409,
    );

    const cancelled = await makeEvent({ by: booker, status: "cancelled" });
    await addGuest(cancelled.bookingId, joiner);
    expect(
      (await scan(host, joiner.personalCode, cancelled.eventId)).status,
    ).toBe(409);

    const early = await makeEvent({ by: booker, startsInHours: 48 });
    await addGuest(early.bookingId, stranger);
    expect(
      (await scan(host, stranger.personalCode, early.eventId)).status,
    ).toBe(409);
    // None of them is an open event to find on its own.
    expect((await scan(host, stranger.personalCode)).status).toBe(404);
  });

  it("does not find a guest taken off the list", async () => {
    const { bookingId } = await makeEvent({ by: booker });
    await addGuest(bookingId, joiner, { inviteStatus: "cancelled" });
    const res = await scan(host, joiner.personalCode);
    expect(res.status).toBe(404);
  });

  it("refuses a code that was replaced, at once, and accepts the new one", async () => {
    const { bookingId } = await makeEvent({ by: booker });
    await addGuest(bookingId, stranger);
    const old = stranger.personalCode;
    const replaced = await request(app)
      .post("/api/v1/personal-code/me/replace")
      .set("Authorization", auth(stranger));
    expect(replaced.status).toBe(200);

    const refused = await scan(host, old);
    expect(refused.status).toBe(404);
    expect(refused.body.code).toBe("PERSONAL_CODE_NOT_FOUND");
    expect((await scan(host, replaced.body.data.code)).status).toBe(200);
  });

  it("needs a signed-in staff member and a code", async () => {
    expect(
      (await request(app).patch("/api/v1/bookings/check-in/person").send({}))
        .status,
    ).toBe(401);
    const res = await request(app)
      .patch("/api/v1/bookings/check-in/person")
      .set("Authorization", auth(host))
      .send({});
    expect(res.status).toBe(400);
  });

  describe("who runs the door", () => {
    /** The event's organizer plus a check-in helper and a person with no access. */
    const withHelper = async (startsInHours?: number) => {
      const made = await makeEvent({ by: booker, startsInHours });
      await prisma.appointment.create({
        data: {
          eventId: made.eventId,
          userId: otherHost.id,
          kind: "check_in_helper",
          status: "active",
          permissions: ["booking:check-in"],
          appointedById: host.id,
        },
      });
      return made;
    };

    it("shows a guest and the citizen who booked the door team: names, photos and parts, never ids", async () => {
      const { bookingId } = await withHelper();
      await addGuest(bookingId, guest);
      for (const viewer of [guest, booker]) {
        const res = await request(app)
          .get(`/api/v1/bookings/${bookingId}`)
          .set("Authorization", auth(viewer));
        expect(res.status).toBe(200);
        const team = res.body.data.doorTeam as {
          name: string;
          role: string;
        }[];
        expect(team.map((m) => [m.name, m.role])).toEqual([
          ["host Person", "owner"],
          ["otherhost Person", "check_in_helper"],
        ]);
        expect(Object.keys(team[0]).sort()).toEqual(["name", "photo", "role"]);
        expect(JSON.stringify(team)).not.toContain(host.id);
        expect(JSON.stringify(team)).not.toContain(host.email);
      }
    });

    it("lists a person once even when they hold two parts, and leaves out an ended appointment", async () => {
      const { eventId, bookingId } = await makeEvent({ by: booker });
      await prisma.appointment.create({
        data: {
          eventId,
          userId: host.id,
          kind: "check_in_helper",
          status: "active",
          permissions: ["booking:check-in"],
          appointedById: host.id,
        },
      });
      await prisma.appointment.create({
        data: {
          eventId,
          userId: otherHost.id,
          kind: "check_in_helper",
          status: "ended",
          permissions: ["booking:check-in"],
          appointedById: host.id,
        },
      });
      await addGuest(bookingId, guest);
      const res = await request(app)
        .get(`/api/v1/bookings/${bookingId}`)
        .set("Authorization", auth(guest));
      expect(
        res.body.data.doorTeam.map((m: { name: string }) => m.name),
      ).toEqual(["host Person"]);
    });

    it("does not add the door team for someone with no place on the booking", async () => {
      const { bookingId } = await makeEvent({ by: booker });
      const res = await request(app)
        .get(`/api/v1/bookings/${bookingId}`)
        .set("Authorization", auth(stranger));
      expect(res.body.data?.doorTeam).toBeUndefined();
    });

    it("shows an invited guest the door team on the invitation", async () => {
      // An invitation link works until the event starts.
      const { bookingId } = await withHelper(5);
      const token = `door-${run}-${Math.random().toString(36).slice(2)}`;
      const row = await addGuest(bookingId, guest, {
        invitationTokenHash: hashToken(token),
        invitedAt: new Date(),
      });
      const res = await request(app).get(`/api/v1/invitations/${token}`);
      expect(res.status).toBe(200);
      expect(
        res.body.data.doorTeam.map((m: { role: string }) => m.role),
      ).toEqual(["owner", "check_in_helper"]);
      const byId = await request(app)
        .get(`/api/v1/bookings/attendees/${row.id}/invitation`)
        .set("Authorization", auth(guest));
      expect(byId.body.data.doorTeam).toEqual(res.body.data.doorTeam);
    });

    it("tells the person scanned who checked them in", async () => {
      const { bookingId } = await makeEvent({ by: booker });
      await addGuest(bookingId, joiner);
      const res = await scan(host, joiner.personalCode);
      expect(res.status).toBe(200);
      await vi.waitFor(async () => {
        const notes = await prisma.notification.findMany({
          where: { userId: joiner.id, type: "BOOKING_CHECKED_IN" },
        });
        expect(notes).toHaveLength(1);
        expect(notes[0].message).toContain("host Person");
        expect(notes[0].message).toContain("Door party");
        expect(JSON.stringify(notes[0].metadata)).toContain(bookingId);
      });
    });

    it("does not tell anyone when the scan stopped a declined guest", async () => {
      const { bookingId } = await makeEvent({ by: booker });
      await addGuest(bookingId, guest, { inviteStatus: "declined" });
      await scan(host, guest.personalCode);
      await new Promise((r) => setTimeout(r, 300));
      expect(
        await prisma.notification.count({
          where: { userId: guest.id, type: "BOOKING_CHECKED_IN" },
        }),
      ).toBe(0);
    });
  });
});
