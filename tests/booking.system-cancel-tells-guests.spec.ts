import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { prisma } from "../src/utils/prisma";
import "./setup";
import BookingRepo from "../src/modules/booking/booking.repository";
import BookingReminderService from "../src/modules/booking/booking-reminder.service";
import PaymentSvc from "../src/modules/payment/payment.service";
import PublicAgreementSvc from "../src/modules/public-agreement/public-agreement.service";

/**
 * When the system cancels an unpaid booking on its own (api#596), its guests
 * are told, as they are when the citizen cancels or the host declines.
 */
describe("a booking the system cancels tells its guests", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  const listedEmail = `sys_listed_${run}@test.com`;
  const declinedEmail = `sys_declined_${run}@test.com`;
  let booker: string, guest: string, host: string;
  const events: string[] = [];

  const makeUser = async (name: string) =>
    (
      await prisma.user.create({
        data: {
          email: `sys_${name}_${run}@test.com`,
          password: "pw",
          name,
          isEmailVerified: true,
        },
        select: { id: true },
      })
    ).id;

  /** An unpaid booking with a guest with an account, one by email, one "no". */
  const makeBooking = async (startsInHours = 240) => {
    const startAt = new Date(Date.now() + startsInHours * HOUR);
    const endAt = new Date(startAt.getTime() + 4 * HOUR);
    const event = await prisma.event.create({
      data: {
        clientId: booker,
        organizerId: host,
        name: `Lapsed ${run}`,
        description: "d",
        eventCategory: "other",
        startAt,
        endAt,
        guestCount: 5,
        totalAmount: 100,
        requestStatus: "approved",
      },
    });
    events.push(event.id);
    const { id } = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: booker,
        guestCount: 5,
        totalAmount: 100,
        status: "pending",
        startAt,
        endAt,
      },
    });
    const row = { bookingId: id, lastName: "Guest", isDraft: false };
    await prisma.bookingAttendee.createMany({
      data: [
        { ...row, firstName: "Ana", userId: guest },
        { ...row, firstName: "Lia", email: listedEmail },
        {
          ...row,
          firstName: "Nop",
          email: declinedEmail,
          inviteStatus: "declined",
        },
      ],
    });
    return id;
  };

  const notices = (userId: string, bookingId: string) =>
    prisma.notification.count({
      where: {
        userId,
        type: "BOOKING_CANCELLED_GUEST",
        metadata: { path: ["bookingId"], equals: bookingId },
      },
    });
  const emails = (to: string, bookingId: string) =>
    prisma.emailOutbox.count({
      where: { to, dedupeKey: { contains: bookingId } },
    });
  const expectGuestsTold = async (bookingId: string) => {
    const { status } = await prisma.booking.findUniqueOrThrow({
      where: { id: bookingId },
    });
    expect(status).toBe("cancelled");
    expect(await notices(guest, bookingId)).toBe(1);
    expect(await emails(listedEmail, bookingId)).toBe(1);
    expect(await emails(declinedEmail, bookingId)).toBe(0);
    expect(await notices(booker, bookingId)).toBe(0);
  };

  /** A payment left pending past its time. */
  const addOldPayment = (bookingId: string) =>
    prisma.invoice.create({
      data: {
        payerId: booker,
        subtotalAmount: 100,
        grossAmount: 100,
        items: {
          create: {
            amount: 100,
            description: "booking",
            sourceType: "booking",
            sourceId: bookingId,
          },
        },
        payments: {
          create: {
            amount: 100,
            method: "card",
            status: "pending",
            createdAt: new Date(Date.now() - 2 * HOUR),
          },
        },
      },
    });

  beforeAll(async () => {
    booker = await makeUser("booker");
    guest = await makeUser("guest");
    host = await makeUser("host");
  });

  afterAll(async () => {
    const ids = [booker, guest, host];
    await prisma.emailOutbox.deleteMany({
      where: { to: { in: [listedEmail, declinedEmail] } },
    });
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.payment.deleteMany({
      where: { invoice: { payerId: booker } },
    });
    await prisma.invoice.deleteMany({ where: { payerId: booker } });
    await prisma.booking.deleteMany({ where: { eventId: { in: events } } });
    await prisma.event.deleteMany({ where: { id: { in: events } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });

  it("when its payment expires, once only", async () => {
    const bookingId = await makeBooking();
    await addOldPayment(bookingId);
    await PaymentSvc.sweepExpiredPayments();
    await PaymentSvc.sweepExpiredPayments();
    await expectGuestsTold(bookingId);
  });

  it("tells the booker once when its time to pay runs out (api#863)", async () => {
    const bookingId = await makeBooking();
    await addOldPayment(bookingId);
    await PaymentSvc.sweepExpiredPayments();
    await PaymentSvc.sweepExpiredPayments();
    const told = await prisma.notification.findMany({
      where: {
        userId: booker,
        type: "BOOKING_AUTO_CANCELLED",
        metadata: { path: ["bookingId"], equals: bookingId },
      },
    });
    expect(told).toHaveLength(1);
    expect(told[0].message).toContain("wasn't paid in time");
  });

  it("when a public event's time to pay runs out", async () => {
    const bookingId = await makeBooking();
    await prisma.bookingPublicListing.create({
      data: {
        bookingId,
        name: "Open night",
        description: "d",
        openSpots: 2,
        agreedAt: new Date(Date.now() - 48 * HOUR),
        payBy: new Date(Date.now() - HOUR),
      },
    });
    await PublicAgreementSvc.sweep();
    await expectGuestsTold(bookingId);
  });

  it("when the time to decide after a decline runs out", async () => {
    const bookingId = await makeBooking();
    const longAgo = new Date(Date.now() - 100 * HOUR);
    await prisma.publicEventAgreement.create({
      data: {
        bookingId,
        partyId: host,
        role: "venue_owner",
        status: "declined",
        deadlineAt: longAgo,
        answeredAt: longAgo,
      },
    });
    await PublicAgreementSvc.sweep();
    await expectGuestsTold(bookingId);
  });

  it("when it is still unpaid as the event starts", async () => {
    const bookingId = await makeBooking(-1);
    await BookingReminderService.runSweep();
    await expectGuestsTold(bookingId);
  });

  it("goes on cancelling when telling the guests fails", async () => {
    const first = await makeBooking();
    const second = await makeBooking();
    await addOldPayment(first);
    await addOldPayment(second);
    const spy = vi
      .spyOn(BookingRepo, "findGuestsToTell")
      .mockRejectedValueOnce(new Error("down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await PaymentSvc.sweepExpiredPayments();
    expect(log).toHaveBeenCalled();
    spy.mockRestore();
    log.mockRestore();
    for (const id of [first, second]) {
      const booking = await prisma.booking.findUniqueOrThrow({
        where: { id },
      });
      expect(booking.status).toBe("cancelled");
    }
    expect((await notices(guest, first)) + (await notices(guest, second))).toBe(
      1,
    );
  });
});
