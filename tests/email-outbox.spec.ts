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
import { renderGuestGoingEmail } from "../src/utils/emails/invitation";
import EmailOutboxSvc, {
  MAX_ATTEMPTS,
} from "../src/modules/email-outbox/email-outbox.service";

const mail = vi.hoisted(() => ({
  deliver: vi.fn(
    async (
      _email: { to: string; subject: string; html: string },
      _key: string,
    ) => "re_1" as string | null,
  ),
}));
vi.mock("../src/utils/emails/base", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  deliverEmail: mail.deliver,
}));

/**
 * The email outbox (api#570). Rows here are made due in the year 2000 and
 * the job is run "then", so rows other test files write right now are never
 * taken by these runs.
 */
describe("email outbox", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const T0 = new Date("2000-01-01T00:00:00Z");
  const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
  const to = (n: string) => `outbox_${n}_${run}@test.com`;

  const rows = () =>
    prisma.emailOutbox.findMany({
      where: { to: { endsWith: `_${run}@test.com` } },
      orderBy: { createdAt: "asc" },
    });
  /** Makes this run's waiting rows due at T0. */
  const dueAtT0 = () =>
    prisma.emailOutbox.updateMany({
      where: { to: { endsWith: `_${run}@test.com` }, status: "pending" },
      data: { nextAttemptAt: T0 },
    });
  const cancelled = (n: string) =>
    ({
      kind: "guest_event_cancelled",
      to: to(n),
      dedupeKey: `test:${run}:${n}`,
      data: { firstName: "Lee", eventName: "Party", startDate: null },
    }) as const;

  beforeEach(async () => {
    mail.deliver.mockReset();
    mail.deliver.mockResolvedValue("re_1");
    await prisma.emailOutbox.deleteMany({
      where: { to: { endsWith: `_${run}@test.com` } },
    });
  });

  afterAll(async () => {
    await prisma.emailOutbox.deleteMany({
      where: { to: { endsWith: `_${run}@test.com` } },
    });
  });

  it("writes an email once, however often it is enqueued", async () => {
    expect(await EmailOutboxSvc.enqueue([cancelled("a")])).toBe(1);
    expect(await EmailOutboxSvc.enqueue([cancelled("a")])).toBe(0);
    expect(await rows()).toHaveLength(1);
  });

  it("retries while the provider is down, then sends once, with the row id as idempotency key", async () => {
    await EmailOutboxSvc.enqueue([cancelled("b")]);
    await dueAtT0();
    mail.deliver.mockRejectedValueOnce(new Error("Resend down"));

    await EmailOutboxSvc.runOnce(T0);
    let [row] = await rows();
    expect(row).toMatchObject({ status: "pending", attempts: 1 });
    expect(row.lastError).toContain("Resend down");
    expect(row.nextAttemptAt).toEqual(at(1));
    expect(row.payload).not.toBeNull();

    // Not due yet: nothing happens.
    await EmailOutboxSvc.runOnce(at(0.5));
    expect(mail.deliver).toHaveBeenCalledTimes(1);

    await EmailOutboxSvc.runOnce(at(2));
    [row] = await rows();
    expect(row).toMatchObject({
      status: "sent",
      attempts: 2,
      providerId: "re_1",
    });
    expect(row.payload).toBeNull();
    expect(mail.deliver).toHaveBeenCalledTimes(2);
    expect(mail.deliver.mock.calls.map((c) => c[1])).toEqual([row.id, row.id]);

    await EmailOutboxSvc.runOnce(at(60));
    expect(mail.deliver).toHaveBeenCalledTimes(2);
  });

  it("two runs at once send each email once", async () => {
    await EmailOutboxSvc.enqueue(["c1", "c2", "c3", "c4", "c5"].map(cancelled));
    await dueAtT0();
    mail.deliver.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return "re_1";
    });
    await Promise.all([EmailOutboxSvc.runOnce(T0), EmailOutboxSvc.runOnce(T0)]);
    expect(mail.deliver).toHaveBeenCalledTimes(5);
    expect((await rows()).every((r) => r.status === "sent")).toBe(true);
  });

  it("gives up after the last attempt and keeps the error", async () => {
    await EmailOutboxSvc.enqueue([cancelled("d")]);
    await prisma.emailOutbox.updateMany({
      where: { to: to("d") },
      data: { attempts: MAX_ATTEMPTS - 1, nextAttemptAt: T0 },
    });
    mail.deliver.mockRejectedValueOnce(new Error("bounced"));
    await EmailOutboxSvc.runOnce(T0);
    const [row] = await rows();
    expect(row).toMatchObject({ status: "dead", attempts: MAX_ATTEMPTS });
    expect(row.lastError).toContain("bounced");
    expect(row.payload).toBeNull();
  });

  it("a row that can't be rendered is dead at once", async () => {
    await prisma.emailOutbox.create({
      data: {
        kind: "no_such_kind",
        to: to("e"),
        dedupeKey: `test:${run}:e`,
        payload: {},
        nextAttemptAt: T0,
      },
    });
    await EmailOutboxSvc.runOnce(T0);
    const [row] = await rows();
    expect(row.status).toBe("dead");
    expect(mail.deliver).not.toHaveBeenCalled();
  });

  describe("guest invitations", () => {
    type Person = { id: string; email: string };
    let host: Person, booker: Person;
    let eventId: string, bookingId: string, placeId: string;
    const startAt = new Date(Date.now() + 10 * 86_400_000);
    const guestEmail = to("guest");
    const auth = (u: Person) => `Bearer ${createTestToken(u.id, u.email)}`;
    const makeUser = (name: string) =>
      prisma.user.create({
        data: {
          email: to(name),
          password: "pw",
          name: `${name} Person`,
          isEmailVerified: true,
        },
        select: { id: true, email: true },
      });
    /** Sends what is waiting and returns the emails that went out. */
    const sendAll = async () => {
      await dueAtT0();
      await EmailOutboxSvc.runOnce(T0);
      return mail.deliver.mock.calls.map((c) => c[0]);
    };
    const lock = () =>
      request(app)
        .post(`/api/v1/bookings/${bookingId}/finalize`)
        .set("Authorization", auth(booker));

    beforeAll(async () => {
      host = await makeUser("host");
      booker = await makeUser("booker");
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
            name: `Mail party ${run}`,
            description: "d",
            eventCategory: "other",
            startAt,
            endAt: new Date(startAt.getTime() + 3_600_000),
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
            endAt: new Date(startAt.getTime() + 3_600_000),
            status: "confirmed",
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
      await prisma.notification.deleteMany({ where: { userId: booker.id } });
      await prisma.booking.deleteMany({ where: { eventId } });
      await prisma.event.deleteMany({ where: { id: eventId } });
      await prisma.place.deleteMany({ where: { id: placeId } });
      await prisma.user.deleteMany({
        where: { id: { in: [host.id, booker.id] } },
      });
    });

    it("locking writes one invitation email per email guest, link encrypted, no address", async () => {
      await prisma.bookingAttendee.create({
        data: { bookingId, firstName: "Ana", lastName: "G", email: guestEmail },
      });
      await lock();
      const [row, ...more] = await rows();
      expect(more).toHaveLength(0);
      expect(row.kind).toBe("guest_invitation");
      expect(JSON.stringify(row.payload)).not.toContain("/invite/");

      const [email] = await sendAll();
      expect(email.to).toBe(guestEmail);
      expect(email.html).toMatch(/\/invite\/[A-Za-z0-9_-]{43}/);
      expect(email.html).toContain(`Mail party ${run}`);
      expect(email.html).toContain("Makati");
      expect(email.html).not.toContain("Secret St");
      // Zero-width spaces stop inboxes linking the masked address.
      expect(email.html.replace(/&#8203;/g, "")).toContain("o***@test.com");

      // The link in the email is the one the invitation answers to.
      const token = email.html.match(/\/invite\/([A-Za-z0-9_-]{43})/)![1];
      const res = await request(app).get(`/api/v1/invitations/${token}`);
      expect(res.status).toBe(200);
    });

    it("a resend stops the old email if it is still waiting", async () => {
      const guest = await prisma.bookingAttendee.create({
        data: { bookingId, firstName: "Ana", lastName: "G", email: guestEmail },
      });
      await lock();
      const res = await request(app)
        .post(`/api/v1/bookings/attendees/${guest.id}/invitation/resend`)
        .set("Authorization", auth(booker));
      expect(res.status).toBe(200);
      const [old, fresh] = await rows();
      expect(old).toMatchObject({ status: "dead", lastError: "replaced" });
      expect(old.payload).toBeNull();
      expect(fresh.status).toBe("pending");
      expect(await sendAll()).toHaveLength(1);
    });

    it("accepting without an account emails the guest (never a private address) once, and not yet the booker", async () => {
      await prisma.bookingAttendee.create({
        data: { bookingId, firstName: "Ana", lastName: "G", email: guestEmail },
      });
      await lock();
      const [invite] = await sendAll();
      const token = invite.html.match(/\/invite\/([A-Za-z0-9_-]{43})/)![1];
      mail.deliver.mockClear();

      const answer = () =>
        request(app)
          .patch(`/api/v1/invitations/${token}/respond`)
          .send({ status: "accepted" });
      expect((await answer()).status).toBe(200);
      expect((await answer()).status).toBe(200);

      const sent = await sendAll();
      expect(sent).toHaveLength(1);
      const toGuest = sent.find((e) => e.to === guestEmail)!;
      expect(toGuest.subject).toContain("You're going");
      expect(toGuest.html).not.toContain("Secret St");
      expect(toGuest.html).toContain("Sign in to FoxPassport to see it");
    });

    it("one still waiting from before carries its old address nowhere", async () => {
      // Written by the version before api#840, which put any address here.
      await prisma.emailOutbox.create({
        data: {
          kind: "guest_going",
          to: guestEmail,
          dedupeKey: `test:${run}:old_going`,
          payload: {
            guestFirstName: "Ana",
            hostFirstName: "Host",
            eventName: "Party",
            startDate: new Date().toISOString(),
            placeName: `Garden ${run}`,
            address: `12 Secret St ${run}`,
            inviteEmail: null,
          },
        },
      });
      const [email] = await sendAll();
      expect(email.html).toContain(`Garden ${run}`);
      expect(JSON.stringify(email)).not.toContain("Secret St");
    });

    it("a Venue's address is in the email as before", () => {
      const email = renderGuestGoingEmail({
        to: guestEmail,
        guestFirstName: "Ana",
        hostFirstName: "Host",
        eventName: "Party",
        startDate: new Date().toISOString(),
        placeName: "Grand Hall",
        venueAddress: "7 Ayala Avenue",
        isPrivatePlace: false,
        inviteEmail: null,
      });
      expect(email.html).toContain("7 Ayala Avenue");
      expect(email.text).toContain("Address: 7 Ayala Avenue");
    });
  });
});
