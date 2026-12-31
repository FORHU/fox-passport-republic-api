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
import BookingEditRequestSvc from "../src/modules/booking-edit-request/booking-edit-request.service";
import PaymentRepo from "../src/modules/payment/payment.repository";

const emails = vi.hoisted(() => ({
  booker: vi.fn(async () => true),
}));
vi.mock("../src/utils/emails/cancellation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendBookingCancelledEmail: emails.booker,
}));

/**
 * When a booking is cancelled (api#585) or moves to a new date (api#588),
 * everyone on its guest list is told, people who joined a public event
 * included.
 */
describe("cancelling a booking tells its guests (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let owner: Person, host: Person, invited: Person, joiner: Person;
  let declined: Person, mayor: Person;
  let eventId: string, bookingId: string, venueId: string;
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
    [owner, host, invited, joiner, declined, mayor].map((u) => u.id);
  const told = (u: Person, type = "BOOKING_CANCELLED_GUEST") =>
    prisma.notification.findMany({ where: { userId: u.id, type } });
  const outbox = (kind: string) =>
    prisma.emailOutbox.findMany({ where: { to: listedEmail, kind } });
  /** The guests are told after the answer: wait for it. */
  const settle = async () => {
    for (let i = 0; i < 40; i++) {
      if ((await told(joiner)).length > 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const clearBookings = async () => {
    await prisma.bookingEditRequest.deleteMany({
      where: { booking: { eventId } },
    });
    await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
    const paidBy = { payerId: owner.id };
    await prisma.payment.deleteMany({ where: { invoice: paidBy } });
    await prisma.invoice.deleteMany({ where: paidBy });
    await prisma.booking.deleteMany({ where: { eventId } });
  };

  beforeAll(async () => {
    owner = await makeUser("owner");
    host = await makeUser("host");
    invited = await makeUser("invited");
    joiner = await makeUser("joiner");
    declined = await makeUser("declined");
    mayor = await makeUser("mayor");
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: mayor.id,
          category: "indoor",
          name: `Told hall ${run}`,
          description: "d",
          capacity: 20,
          price: 1000,
          billingRate: "daily",
          address: "5 Test Street",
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
    await prisma.emailOutbox.deleteMany({ where: { to: listedEmail } });
    await prisma.notification.deleteMany({
      where: { userId: { in: everyone() } },
    });
    await clearBookings();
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
    await prisma.emailOutbox.deleteMany({ where: { to: listedEmail } });
    await prisma.notification.deleteMany({
      where: { userId: { in: everyone() } },
    });
    await clearBookings();
    await prisma.event.delete({ where: { id: eventId } });
    await prisma.venue.delete({ where: { id: venueId } });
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
    // Listed only by email: an email, through the outbox (api#570).
    const [mail, ...more] = await outbox("guest_event_cancelled");
    expect(more).toHaveLength(0);
    expect(mail.payload).toMatchObject({
      firstName: "Lee",
      eventName: `Told ${run}`,
    });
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

  it("when a date change is approved", async () => {
    // A direct venue booking, paid, priced above what the new days cost.
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "confirmed", totalAmount: 1_000_000 },
    });
    await prisma.eventVenueTransaction.create({
      data: {
        eventId,
        bookingId,
        venueId,
        providerId: mayor.id,
        agreedPrice: 1000,
        status: "approved",
      },
    });
    await PaymentRepo.createPayment({
      bookingId,
      amount: 1_000_000,
      currency: "PHP",
      transactionId: `pi_told_${run}`,
      method: "stripe",
      paymentType: "full",
      paymentStatus: "paid",
      paidAt: new Date(),
    });
    const DAY = 86_400_000;
    const newStart = new Date(startAt.getTime() + DAY);
    const asked = await BookingEditRequestSvc.create({
      bookingKind: "booking",
      bookingId,
      requestedById: owner.id,
      proposedStartDate: newStart.toISOString(),
      proposedEndDate: new Date(endAt.getTime() + DAY).toISOString(),
    });
    await BookingEditRequestSvc.approve(asked.id, mayor.id);

    const [note] = await told(invited, "BOOKING_DATE_CHANGED_GUEST");
    expect(note.title).toBe("An event you're going to has a new date");
    expect(note.message).toContain("Your ticket still works");
    expect(await told(joiner, "BOOKING_DATE_CHANGED_GUEST")).toHaveLength(1);
    expect(await told(declined, "BOOKING_DATE_CHANGED_GUEST")).toHaveLength(0);
    expect(await told(owner, "BOOKING_DATE_CHANGED_GUEST")).toHaveLength(0);
    const [mail, ...more] = await outbox("guest_event_moved");
    expect(more).toHaveLength(0);
    expect(mail.payload).toMatchObject({ startDate: newStart.toISOString() });
  });
});
