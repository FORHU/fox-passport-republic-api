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
import type { SystemRole } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import { bookingCache } from "../src/utils/cache-namespaces";

const emails = vi.hoisted(() => ({
  guest: vi.fn(async () => true),
  booker: vi.fn(async () => true),
}));
vi.mock("../src/utils/emails/cancellation", () => ({
  sendBookingCancelledEmail: emails.booker,
  sendGuestEventCancelledEmail: emails.guest,
}));

/**
 * When a booking is cancelled, everyone on its guest list is told, people who
 * joined a public event included (api#585).
 */
describe("cancelling a booking tells its guests (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let owner: Person, host: Person, invited: Person, joiner: Person;
  let declined: Person;
  let eventId: string, bookingId: string;
  const startAt = new Date(Date.now() + 10 * 86_400_000);
  const endAt = new Date(startAt.getTime() + 6 * 3_600_000);
  const listedEmail = `listed_${run}@test.com`;

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `told_${name}_${run}@test.com`,
        password: "pw",
        name,
        isEmailVerified: true,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const everyone = () =>
    [owner, host, invited, joiner, declined].map((u) => u.id);
  const told = (u: Person) =>
    prisma.notification.findMany({
      where: { userId: u.id, type: "BOOKING_CANCELLED_GUEST" },
    });
  /** The guests are told after the answer: wait for it. */
  const settle = async () => {
    for (let i = 0; i < 40; i++) {
      if ((await told(joiner)).length > 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  beforeAll(async () => {
    owner = await makeUser("owner");
    host = await makeUser("host");
    invited = await makeUser("invited");
    joiner = await makeUser("joiner");
    declined = await makeUser("declined");
    eventId = (
      await prisma.event.create({
        data: {
          clientId: owner.id,
          organizerId: host.id,
          name: `Told ${run}`,
          description: "d",
          eventCategory: "other",
          startAt,
          endAt,
          guestCount: 6,
          totalAmount: 100,
        },
      })
    ).id;
  });

  beforeEach(async () => {
    emails.guest.mockClear();
    await prisma.notification.deleteMany({
      where: { userId: { in: everyone() } },
    });
    await prisma.booking.deleteMany({ where: { eventId } });
    bookingId = (
      await prisma.booking.create({
        data: {
          eventId,
          userId: owner.id,
          guestCount: 6,
          totalAmount: 100,
          status: "pending",
          startAt,
          endAt,
          attendees: {
            create: [
              // The citizen on their own list is never told twice.
              {
                firstName: "Owner",
                lastName: "Guest",
                userId: owner.id,
                ticketCode: `TKT-O${run}`,
              },
              {
                firstName: "Ivy",
                lastName: "Guest",
                userId: invited.id,
                ticketCode: `TKT-I${run}`,
              },
              {
                firstName: "Jo",
                lastName: "Guest",
                userId: joiner.id,
                isDraft: false,
                inviteStatus: "accepted",
                joinedAt: new Date(),
                ticketCode: `TKT-J${run}`,
              },
              {
                firstName: "Lee",
                lastName: "Guest",
                email: listedEmail,
                ticketCode: `TKT-L${run}`,
              },
              {
                firstName: "Dee",
                lastName: "Guest",
                userId: declined.id,
                inviteStatus: "declined",
                ticketCode: `TKT-D${run}`,
              },
              {
                firstName: "Nameonly",
                lastName: "Guest",
                ticketCode: `TKT-N${run}`,
              },
            ],
          },
        },
      })
    ).id;
    await bookingCache.invalidateAll();
  });

  afterAll(async () => {
    await prisma.notification.deleteMany({
      where: { userId: { in: everyone() } },
    });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.delete({ where: { id: eventId } });
    await prisma.user.deleteMany({ where: { id: { in: everyone() } } });
  });

  const expectGuestsTold = async () => {
    await settle();
    const [note] = await told(invited);
    expect(note.title).toBe("An event you're going to was cancelled");
    expect(note.message).toContain(`Told ${run}`);
    expect(note.message).toContain("your ticket no longer works");
    expect(await told(joiner)).toHaveLength(1);
    expect(await told(declined)).toHaveLength(0);
    expect(await told(owner)).toHaveLength(0);
    // Listed only by email: an email instead.
    expect(emails.guest).toHaveBeenCalledTimes(1);
    expect(emails.guest).toHaveBeenCalledWith(
      expect.objectContaining({
        to: listedEmail,
        firstName: "Lee",
        eventName: `Told ${run}`,
      }),
    );
  };

  it("when the citizen cancels", async () => {
    const res = await request(app)
      .post(`/api/v1/bookings/${bookingId}/cancel`)
      .set("Authorization", auth(owner));
    expect(res.status).toBe(200);
    await expectGuestsTold();
  });

  it("when the host declines", async () => {
    const res = await request(app)
      .post(`/api/v1/bookings/${bookingId}/decline`)
      .set("Authorization", auth(host))
      .send({ cause: "busy" });
    expect(res.status).toBe(200);
    await expectGuestsTold();
  });
});
