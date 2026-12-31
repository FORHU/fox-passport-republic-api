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
import InvitationSvc, {
  hashToken,
} from "../src/modules/invitation/invitation.service";

/** Guest invitations: one record, a secure link, accept or decline (api#569). */
describe("guest invitations (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string };
  let host: Person, booker: Person, guest: Person, other: Person;
  let newcomer: Person;
  let eventId: string, bookingId: string, placeId: string;
  let startAt: Date;

  const makeUser = (name: string, isEmailVerified = true) =>
    prisma.user.create({
      data: {
        email: `invite_${name}_${run}@test.com`,
        password: "pw",
        name: `${name} Person`,
        isEmailVerified,
      },
      select: { id: true, email: true },
    });
  const auth = (u: Person) => `Bearer ${createTestToken(u.id, u.email)}`;
  const makeGuest = (data: Record<string, unknown> = {}) =>
    prisma.bookingAttendee.create({
      data: {
        bookingId,
        firstName: "Ana",
        lastName: "Guest",
        ticketCode: `TKT-${Math.random().toString(16).slice(2, 10)}`,
        ...data,
      },
    });
  /** A guest already invited, with a link token we know. */
  const invited = async (data: Record<string, unknown> = {}) => {
    const token = `tok-${Math.random().toString(36).slice(2)}-${run}`;
    const row = await makeGuest({
      invitationTokenHash: hashToken(token),
      invitedAt: new Date(),
      ...data,
    });
    return { row, token };
  };
  const reload = (id: string) =>
    prisma.bookingAttendee.findUniqueOrThrow({
      where: { id },
      omit: { invitationTokenHash: false },
    });
  const view = (token: string) =>
    request(app).get(`/api/v1/invitations/${token}`);
  const respond = (token: string, status: string, u?: Person) => {
    const req = request(app).patch(`/api/v1/invitations/${token}/respond`);
    if (u) req.set("Authorization", auth(u));
    return req.send({ status });
  };
  const readAs = (id: string, u?: Person) => {
    const req = request(app).get(`/api/v1/bookings/attendees/${id}/invitation`);
    if (u) req.set("Authorization", auth(u));
    return req;
  };
  const lock = () =>
    request(app)
      .post(`/api/v1/bookings/${bookingId}/finalize`)
      .set("Authorization", auth(booker));
  const reopen = () =>
    request(app)
      .post(`/api/v1/bookings/${bookingId}/reopen-guests`)
      .set("Authorization", auth(booker));
  const notes = (u: Person, type: string) =>
    prisma.notification.findMany({ where: { userId: u.id, type } });
  // Notifications are sent without holding up the answer.
  const expectNotes = (u: Person, type: string, n: number) =>
    vi.waitFor(async () => expect(await notes(u, type)).toHaveLength(n));
  const setStatus = (status: "pending" | "confirmed") =>
    prisma.booking.update({ where: { id: bookingId }, data: { status } });

  beforeAll(async () => {
    host = await makeUser("host");
    booker = await makeUser("booker");
    guest = await makeUser("guest");
    other = await makeUser("other");
    newcomer = await makeUser("newcomer", false);
    startAt = new Date(Date.now() + 10 * 86_400_000);
    const endAt = new Date(startAt.getTime() + 6 * 3_600_000);
    placeId = (
      await prisma.place.create({
        data: {
          creatorId: host.id,
          name: `Garden ${run}`,
          city: "Makati",
          country: "Philippines",
          addressLine: `12 Secret St ${run}`,
          lat: 14.55,
          lng: 121.02,
        },
      })
    ).id;
    eventId = (
      await prisma.event.create({
        data: {
          clientId: booker.id,
          organizerId: host.id,
          placeId,
          name: `Invite party ${run}`,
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
          userId: booker.id,
          guestCount: 3,
          totalAmount: 100,
          startAt,
          endAt,
          status: "confirmed",
        },
      })
    ).id;
  });

  beforeEach(async () => {
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    // Earlier acceptance cases can enqueue `guest_going` to this same fixture
    // account. The invitation email assertion below must not read that older
    // outbox row as if it were the current invitation.
    await prisma.emailOutbox.deleteMany({
      where: { to: { equals: guest.email, mode: "insensitive" } },
    });
    await prisma.notification.deleteMany({
      where: { userId: { in: [booker.id, guest.id] } },
    });
    // An earlier accept leaves a "guest_going" email; the outbox checks read
    // the first row unordered, so clear it between tests.
    await prisma.emailOutbox.deleteMany({
      where: { to: { in: [booker.email, guest.email], mode: "insensitive" } },
    });
    await prisma.booking.update({
      where: { id: bookingId },
      data: { isGuestListLocked: false, status: "confirmed", startAt },
    });
  });

  afterAll(async () => {
    await prisma.emailOutbox.deleteMany({
      where: {
        to: {
          in: [guest.email, booker.email],
          mode: "insensitive",
        },
      },
    });
    await prisma.notification.deleteMany({
      where: { userId: { in: [booker.id, guest.id] } },
    });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.place.deleteMany({ where: { id: placeId } });
    await prisma.user.deleteMany({
      where: {
        id: { in: [host, booker, guest, other, newcomer].map((u) => u.id) },
      },
    });
  });

  const bookerEmails = (attendeeId: string) =>
    prisma.emailOutbox.count({
      where: { dedupeKey: { startsWith: `invitation_answer:${attendeeId}:` } },
    });

  describe("sending", () => {
    it("invites each guest once when the list is locked, never twice", async () => {
      const citizen = await makeGuest({ userId: guest.id });
      const byEmail = await makeGuest({ email: `friend_${run}@test.com` });
      const res = await lock();
      expect(res.status).toBe(200);
      expect(res.body.data.invited).toBe(2);

      const first = await reload(citizen.id);
      expect(first.invitedAt).toBeInstanceOf(Date);
      expect(first.invitationTokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect((await reload(byEmail.id)).invitedAt).toBeInstanceOf(Date);

      expect((await reopen()).status).toBe(200);
      const again = await lock();
      expect(again.body.data.invited).toBe(0);
      expect(await reload(citizen.id)).toMatchObject({
        invitedAt: first.invitedAt,
        invitationTokenHash: first.invitationTokenHash,
      });
      await expectNotes(guest, "BOOKING_INVITATION", 1);
    });

    it("waits for a pending booking to be confirmed", async () => {
      await setStatus("pending");
      const a = await makeGuest({ userId: guest.id });
      expect((await lock()).body.data.invited).toBe(0);
      expect((await reload(a.id)).invitedAt).toBeNull();

      await setStatus("confirmed");
      expect(await InvitationSvc.sendForBooking(bookingId)).toBe(1);
      expect((await reload(a.id)).invitedAt).toBeInstanceOf(Date);
      expect(await InvitationSvc.sendForBooking(bookingId)).toBe(0);
    });

    it("never invites someone who joined a public event", async () => {
      const joined = await makeGuest({
        userId: other.id,
        joinedAt: new Date(),
        inviteStatus: "accepted",
      });
      expect((await lock()).body.data.invited).toBe(0);
      expect((await reload(joined.id)).invitedAt).toBeNull();
    });

    it("never shows the token hash in the booking", async () => {
      await invited({ userId: guest.id });
      const res = await request(app)
        .get(`/api/v1/bookings/${bookingId}`)
        .set("Authorization", auth(booker));
      expect(res.status).toBe(200);
      const [row] = res.body.data.attendees;
      expect(row.invitedAt).toBeTruthy();
      expect(row).not.toHaveProperty("invitationTokenHash");
    });
  });

  describe("reading by link", () => {
    it("shows the event, date, city and host's first name, never the address before accepting", async () => {
      const { token } = await invited({ email: `friend_${run}@test.com` });
      await makeGuest({ firstName: "Other", email: `x_${run}@test.com` });
      const res = await view(token);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        event: { name: `Invite party ${run}`, city: "Makati" },
        hostFirstName: "booker",
        status: "pending",
        address: null,
      });
      expect(JSON.stringify(res.body)).not.toContain("Secret St");
      expect(JSON.stringify(res.body)).not.toContain(`x_${run}`);
      expect(JSON.stringify(res.body)).not.toContain("totalAmount");
    });

    it("refuses an unknown or removed guest's link alike", async () => {
      expect((await view("not-a-real-token")).status).toBe(404);
      const removed = await invited({ inviteStatus: "cancelled" });
      expect((await view(removed.token)).status).toBe(404);
      expect((await respond(removed.token, "accepted")).status).toBe(404);
    });
  });

  describe("answering by link", () => {
    it("accepts without signing in, and the address waits for an account; the booker isn't told until they sign up", async () => {
      const { row, token } = await invited({ email: `friend_${run}@test.com` });
      const res = await respond(token, "accepted");
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        address: null,
        addressStatus: "sign_in",
      });
      expect(JSON.stringify(res.body)).not.toContain("Secret St");
      const after = await reload(row.id);
      expect(after.inviteStatus).toBe("accepted");
      expect(after.respondedAt).toBeInstanceOf(Date);
      expect(after.userId).toBeNull();
      await new Promise((r) => setTimeout(r, 300));
      expect(await notes(booker, "BOOKING_INVITATION_ACCEPTED")).toHaveLength(
        0,
      );
      expect(await bookerEmails(row.id)).toBe(0);
    });

    it("shows which email to sign up with, masked, until an account holds it", async () => {
      const { token } = await invited({ email: `ana.cruz_${run}@company.com` });
      const res = await view(token);
      expect(res.body.data).toMatchObject({
        hasAccount: false,
        inviteEmail: "a***@company.com",
      });
      expect(JSON.stringify(res.body)).not.toContain("ana.cruz");
    });

    it("signed in with the invited email, the link claims the invitation", async () => {
      const { row, token } = await invited({ email: other.email });
      const res = await respond(token, "accepted", other);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        hasAccount: true,
        inviteEmail: null,
      });
      expect((await reload(row.id)).userId).toBe(other.id);

      // Held now: nobody else takes it over.
      await respond(token, "accepted", guest);
      expect((await reload(row.id)).userId).toBe(other.id);
    });

    it("claims an invitation answered before the account existed, telling the booker once", async () => {
      const { row, token } = await invited({ email: guest.email });
      expect((await respond(token, "accepted")).status).toBe(200);
      expect(await bookerEmails(row.id)).toBe(0);

      expect((await respond(token, "accepted", guest)).status).toBe(200);
      expect((await reload(row.id)).userId).toBe(guest.id);
      await expectNotes(booker, "BOOKING_INVITATION_ACCEPTED", 1);
      expect(await bookerEmails(row.id)).toBe(1);
      // Give a second notification the chance to land before counting.
      await new Promise((r) => setTimeout(r, 300));
      expect(await notes(booker, "BOOKING_INVITATION_ACCEPTED")).toHaveLength(
        1,
      );
    });

    it("never lets the booker, or someone already on the booking, claim one", async () => {
      const { row, token } = await invited({ email: `friend_${run}@test.com` });
      await respond(token, "accepted", booker);
      expect((await reload(row.id)).userId).toBeNull();

      await makeGuest({ userId: guest.id, firstName: "Already" });
      await respond(token, "accepted", guest);
      expect((await reload(row.id)).userId).toBeNull();
    });

    it("a guest who changes their mind leaves the booker one email and one notice, with the last answer", async () => {
      const { row, token } = await invited({ userId: guest.id });
      for (const status of ["declined", "accepted", "declined", "accepted"]) {
        expect((await respond(token, status)).status).toBe(200);
      }
      // One notice, the last answer; the earlier unread ones were replaced.
      await vi.waitFor(async () => {
        expect(await notes(booker, "BOOKING_INVITATION_ACCEPTED")).toHaveLength(
          1,
        );
        expect(await notes(booker, "BOOKING_INVITATION_DECLINED")).toHaveLength(
          0,
        );
      });
      // One email still waiting, saying yes, and not sent for a couple of minutes.
      const waiting = await prisma.emailOutbox.findMany({
        where: {
          dedupeKey: { startsWith: `invitation_answer:${row.id}:` },
          status: "pending",
        },
      });
      expect(waiting).toHaveLength(1);
      expect(waiting[0].payload).toMatchObject({ accepted: true });
      expect(waiting[0].nextAttemptAt.getTime()).toBeGreaterThan(
        Date.now() + 60_000,
      );
    });

    it("stops one link from being answered over and over", async () => {
      const { token } = await invited({ userId: guest.id });
      const statuses = Array.from({ length: 10 }, (_, i) =>
        i % 2 ? "accepted" : "declined",
      );
      for (const status of statuses) {
        expect((await respond(token, status)).status).toBe(200);
      }
      const res = await respond(token, "accepted");
      expect(res.status).toBe(429);
      expect(res.body.message).toMatch(/too many times/i);
    });

    it("a decline leaves the booking's total alone", async () => {
      const { token } = await invited({ userId: guest.id });
      expect((await respond(token, "declined")).status).toBe(200);
      const booking = await prisma.booking.findUniqueOrThrow({
        where: { id: bookingId },
      });
      expect(Number(booking.totalAmount)).toBe(100);
      await expectNotes(booker, "BOOKING_INVITATION_DECLINED", 1);
    });

    it("the link stops working once the event has started", async () => {
      const { token } = await invited();
      await prisma.booking.update({
        where: { id: bookingId },
        data: { startAt: new Date(Date.now() - 60_000) },
      });
      expect((await view(token)).status).toBe(409);
      expect((await respond(token, "accepted")).status).toBe(409);
    });

    it("says who runs the door while the event is on, and not after it ends or is cancelled", async () => {
      const { row, token } = await invited({ userId: guest.id });
      const { endAt } = await prisma.booking.findUniqueOrThrow({
        where: { id: bookingId },
      });
      const set = (data: {
        endAt?: Date;
        status?: "confirmed" | "cancelled";
      }) => prisma.booking.update({ where: { id: bookingId }, data });
      await prisma.booking.update({
        where: { id: bookingId },
        data: { startAt: new Date(Date.now() - 60_000) },
      });
      try {
        for (const res of [await view(token), await readAs(row.id, guest)]) {
          expect(res.status).toBe(409);
          expect(res.body.code).toBe("INVITATION_CLOSED");
          expect(res.body.data).toBeUndefined();
          expect(res.body.doorTeam).toContainEqual({
            name: "host Person",
            photo: null,
            role: "owner",
          });
        }
        expect(
          (await respond(token, "accepted")).body.doorTeam,
        ).toBeUndefined();

        await set({ status: "cancelled" });
        expect((await view(token)).body.doorTeam).toBeUndefined();

        await set({ status: "confirmed", endAt: new Date(Date.now() - 1_000) });
        const over = await view(token);
        expect(over.status).toBe(409);
        expect(over.body.doorTeam).toBeUndefined();
      } finally {
        await set({ endAt });
      }
    });

    it("a booking moved to a later date keeps its links until the new start", async () => {
      const { token } = await invited();
      await prisma.booking.update({
        where: { id: bookingId },
        data: { startAt: new Date(startAt.getTime() + 7 * 86_400_000) },
      });
      expect((await respond(token, "accepted")).status).toBe(200);
    });
  });

  describe("reading by guest id (the app's notification)", () => {
    it("shows the invited guest their invitation, always with the latest answer", async () => {
      const { row, token } = await invited({ userId: guest.id });
      const pending = await readAs(row.id, guest);
      expect(pending.status).toBe(200);
      expect(pending.body.data).toMatchObject({
        status: "pending",
        hostFirstName: "booker",
        hasAccount: true,
        inviteEmail: null,
        address: null,
      });

      // Answered elsewhere (the email's link): the app sees it when opened.
      expect((await respond(token, "accepted")).status).toBe(200);
      const accepted = await readAs(row.id, guest);
      expect(accepted.body.data).toMatchObject({
        status: "accepted",
        address: `12 Secret St ${run}`,
      });

      expect((await respond(token, "declined")).status).toBe(200);
      expect((await readAs(row.id, guest)).body.data).toMatchObject({
        status: "declined",
        address: null,
      });
    });

    it("needs a session, and hides it from everyone but the invited account", async () => {
      const { row } = await invited({ userId: guest.id });
      expect((await readAs(row.id)).status).toBe(401);
      // An id is no secret: anyone else gets not found, like an unknown id.
      expect((await readAs(row.id, other)).status).toBe(404);
      expect((await readAs(row.id, booker)).status).toBe(404);
      expect(
        (await readAs("00000000-0000-4000-8000-000000000000", guest)).status,
      ).toBe(404);
    });

    it("lets the account with the invited verified email read it, without claiming it", async () => {
      const { row } = await invited({ email: guest.email });
      const res = await readAs(row.id, guest);
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("pending");
      expect((await reload(row.id)).userId).toBeNull();
    });

    it("is closed once the event has started, and for a guest taken off the list", async () => {
      const { row } = await invited({ userId: guest.id });
      await prisma.booking.update({
        where: { id: bookingId },
        data: { startAt: new Date(Date.now() - 60_000) },
      });
      expect((await readAs(row.id, guest)).status).toBe(409);

      await prisma.booking.update({
        where: { id: bookingId },
        data: { startAt },
      });
      await prisma.bookingAttendee.update({
        where: { id: row.id },
        data: { inviteStatus: "cancelled" },
      });
      expect((await readAs(row.id, guest)).status).toBe(404);
    });
  });

  describe("resending", () => {
    it("replaces the link for the booker only; the old one stops working", async () => {
      const { row, token } = await invited({ userId: guest.id });
      const path = `/api/v1/bookings/attendees/${row.id}/invitation/resend`;
      // api#899: the guest is told no; a stranger can't tell the guest exists.
      for (const [u, status] of [
        [other, 404],
        [guest, 403],
      ] as const) {
        const res = await request(app).post(path).set("Authorization", auth(u));
        expect(res.status, u.email).toBe(status);
      }
      const res = await request(app)
        .post(path)
        .set("Authorization", auth(booker));
      expect(res.status).toBe(200);
      expect((await view(token)).status).toBe(404);
      expect((await reload(row.id)).invitationTokenHash).not.toBe(
        hashToken(token),
      );
    });
  });

  describe("removing an invited guest", () => {
    it("keeps them as cancelled, frees their place and kills their ticket and link", async () => {
      await prisma.booking.update({
        where: { id: bookingId },
        data: { guestCount: 1 },
      });
      try {
        const { row, token } = await invited({ userId: guest.id });
        const del = await request(app)
          .delete(`/api/v1/bookings/attendees/${row.id}`)
          .set("Authorization", auth(booker));
        expect(del.status).toBe(200);
        expect(await reload(row.id)).toMatchObject({
          inviteStatus: "cancelled",
          ticketCode: null,
          invitationTokenHash: null,
        });
        expect((await view(token)).status).toBe(404);

        const add = await request(app)
          .post(`/api/v1/bookings/${bookingId}/attendees`)
          .set("Authorization", auth(booker))
          .send({ firstName: "New", lastName: "Guest" });
        expect(add.status).toBe(201);

        const res = await request(app)
          .get(`/api/v1/bookings/${bookingId}`)
          .set("Authorization", auth(guest));
        expect(res.status).toBe(404);
      } finally {
        await prisma.booking.update({
          where: { id: bookingId },
          data: { guestCount: 3 },
        });
      }
    });

    it("still deletes a guest who was never invited", async () => {
      const a = await makeGuest();
      await request(app)
        .delete(`/api/v1/bookings/attendees/${a.id}`)
        .set("Authorization", auth(booker));
      expect(
        await prisma.bookingAttendee.findUnique({ where: { id: a.id } }),
      ).toBeNull();
    });
  });

  describe("guests already on FoxPassport", () => {
    const outboxTo = (email: string) =>
      prisma.emailOutbox.findMany({
        where: { to: { equals: email, mode: "insensitive" } },
      });

    it("an invited email with an account, even unverified, is connected, notified in the app and emailed", async () => {
      const existing = await makeUser(`existing${Date.now()}`, false);
      try {
        const a = await makeGuest({ email: existing.email.toUpperCase() });
        expect((await lock()).body.data.invited).toBe(1);
        expect((await reload(a.id)).userId).toBe(existing.id);
        await expectNotes(existing, "BOOKING_INVITATION", 1);
        const [mail] = await outboxTo(existing.email);
        expect(mail.kind).toBe("guest_invitation");
        expect(mail.payload).toMatchObject({
          hasAccount: true,
          inviteEmail: null,
        });
      } finally {
        await prisma.emailOutbox.deleteMany({
          where: { to: { equals: existing.email, mode: "insensitive" } },
        });
        await prisma.notification.deleteMany({
          where: { userId: existing.id },
        });
        await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
        await prisma.user.delete({ where: { id: existing.id } });
      }
    });

    it("a guest picked from the app is emailed at their account's address too", async () => {
      await makeGuest({ userId: guest.id });
      await lock();
      await expectNotes(guest, "BOOKING_INVITATION", 1);
      const [mail] = await outboxTo(guest.email);
      expect(mail.kind).toBe("guest_invitation");
      expect(mail.payload).toMatchObject({ hasAccount: true });
      await prisma.emailOutbox.deleteMany({ where: { to: guest.email } });
    });

    it("answering marks their invitation notice read", async () => {
      const { row, token } = await invited({ userId: guest.id });
      const note = await prisma.notification.create({
        data: {
          userId: guest.id,
          type: "BOOKING_INVITATION",
          title: "You're invited",
          message: "test",
          metadata: { bookingId, attendeeId: row.id },
        },
      });
      expect((await respond(token, "accepted")).status).toBe(200);
      await vi.waitFor(async () =>
        expect(
          (
            await prisma.notification.findUniqueOrThrow({
              where: { id: note.id },
            })
          ).isRead,
        ).toBe(true),
      );
      await prisma.emailOutbox.deleteMany({ where: { to: guest.email } });
    });
  });

  describe("registering with the invited email", () => {
    it("links the invitation once the email is verified, not before", async () => {
      const a = await invited({ email: newcomer.email });
      expect(await InvitationSvc.linkVerifiedEmail(newcomer.id)).toBe(0);
      expect((await reload(a.row.id)).userId).toBeNull();

      await prisma.user.update({
        where: { id: newcomer.id },
        data: { isEmailVerified: true },
      });
      expect(await InvitationSvc.linkVerifiedEmail(newcomer.id)).toBe(1);
      expect((await reload(a.row.id)).userId).toBe(newcomer.id);
    });

    it("tells the booker of an earlier yes once the guest finishes signing up", async () => {
      await prisma.user.update({
        where: { id: newcomer.id },
        data: { isEmailVerified: false },
      });
      const { row, token } = await invited({ email: newcomer.email });
      expect((await respond(token, "accepted")).status).toBe(200);
      expect(await bookerEmails(row.id)).toBe(0);

      await prisma.user.update({
        where: { id: newcomer.id },
        data: { isEmailVerified: true },
      });
      await InvitationSvc.linkVerifiedEmail(newcomer.id);
      await expectNotes(booker, "BOOKING_INVITATION_ACCEPTED", 1);
      expect(await bookerEmails(row.id)).toBe(1);

      // Verified again (any later profile change): nothing more.
      await InvitationSvc.linkVerifiedEmail(newcomer.id);
      expect(await bookerEmails(row.id)).toBe(1);
    });
  });
});
