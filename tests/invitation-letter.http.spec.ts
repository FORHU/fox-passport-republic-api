import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import { hashToken } from "../src/modules/invitation/invitation.service";
import { stampDate } from "../src/modules/invitation/invitation-letter.pdf";

/** The guest's A4 letter, stamped once they attend (api#573). */
describe("guest invitation letter (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string };
  let host: Person, booker: Person, guest: Person, other: Person;
  let eventId: string, bookingId: string, attendeeId: string, placeId: string;
  const token = `letter-${run}`;
  const auth = (u: Person) => `Bearer ${createTestToken(u.id, u.email)}`;
  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `letter_${name}_${run}@test.com`,
        password: "pw",
        name: `${name} Person`,
        isEmailVerified: true,
      },
      select: { id: true, email: true },
    });
  const pdf = (res: request.Response) => res.body.toString("latin1");
  const asPdf = (r: request.Test) =>
    r.buffer(true).parse((res, cb) => {
      const parts: Buffer[] = [];
      res.on("data", (c: Buffer) => parts.push(c));
      res.on("end", () => cb(null, Buffer.concat(parts)));
    });

  beforeAll(async () => {
    host = await makeUser("host");
    booker = await makeUser("booker");
    guest = await makeUser("guest");
    other = await makeUser("other");
    const startAt = new Date(Date.now() + 10 * 86_400_000);
    const endAt = new Date(startAt.getTime() + 6 * 3_600_000);
    const place = await prisma.place.create({
      data: {
        creatorId: host.id,
        name: `Garden ${run}`,
        city: "Makati",
        country: "Philippines",
        addressLine: `12 Secret St ${run}`,
        lat: 14.55,
        lng: 121.02,
      },
    });
    const event = await prisma.event.create({
      data: {
        clientId: booker.id,
        organizerId: host.id,
        placeId: place.id,
        name: `Letter party ${run}`,
        description: "d",
        eventCategory: "other",
        startAt,
        endAt,
        guestCount: 2,
        totalAmount: 100,
      },
    });
    eventId = event.id;
    placeId = place.id;
    bookingId = (
      await prisma.booking.create({
        data: {
          eventId,
          userId: booker.id,
          guestCount: 2,
          totalAmount: 100,
          startAt,
          endAt,
          status: "confirmed",
        },
      })
    ).id;
    attendeeId = (
      await prisma.bookingAttendee.create({
        data: {
          bookingId,
          userId: guest.id,
          firstName: "Ana",
          lastName: "Guest",
          inviteStatus: "pending",
          invitedAt: new Date(),
          invitationTokenHash: hashToken(token),
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.passportStamp.deleteMany({ where: { bookingId } });
    await prisma.bookingAttendee.deleteMany({ where: { bookingId } });
    await prisma.booking.deleteMany({ where: { id: bookingId } });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.passport.deleteMany({ where: { userId: guest.id } });
    await prisma.place.deleteMany({ where: { creatorId: host.id } });
    await prisma.user.deleteMany({
      where: { id: { in: [host.id, booker.id, guest.id, other.id] } },
    });
  });

  const byToken = () =>
    asPdf(request(app).get(`/api/v1/invitations/${token}/letter`));
  const byId = (u?: Person) => {
    const r = request(app).get(
      `/api/v1/bookings/attendees/${attendeeId}/invitation/letter`,
    );
    if (u) r.set("Authorization", auth(u));
    return asPdf(r);
  };

  it("gives a PDF by the link", async () => {
    const res = await byToken();
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/pdf");
    expect(pdf(res).startsWith("%PDF")).toBe(true);
  });

  it("an unknown link is not found", async () => {
    const res = await asPdf(
      request(app).get("/api/v1/invitations/nope/letter"),
    );
    expect(res.status).toBe(404);
  });

  it("the guest and the booker can open it by guest id", async () => {
    expect((await byId(guest)).status).toBe(200);
    expect((await byId(booker)).status).toBe(200);
  });

  it("nobody else can: signed out is 401, others get not found", async () => {
    expect((await byId()).status).toBe(401);
    expect((await byId(other)).status).toBe(404);
  });

  it("is unstamped before check-in, stamped after", async () => {
    const before = (await byId(guest)).body as Buffer;
    const passport = await prisma.passport.create({
      data: { userId: guest.id },
    });
    await prisma.passportStamp.create({
      data: {
        passportId: passport.id,
        bookingId,
        attendeeId,
        forGuest: true,
        eventId,
        eventName: "Letter party",
        eventDate: new Date("2026-12-02T10:00:00Z"),
        locationType: "place",
        placeId,
        locationName: "Garden",
        locationCity: "Makati",
        xpEarned: 0,
      },
    });
    const after = (await byId(guest)).body as Buffer;
    // The stamp adds drawing operators, so the letter grows once stamped.
    expect(after.length).toBeGreaterThan(before.length);
    expect(stampDate(new Date("2026-12-02T10:00:00Z"))).toBe("02 DEC 2026");
  });
});
