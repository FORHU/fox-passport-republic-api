import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/utils/prisma";
import BookingSvc from "../src/modules/booking/booking.service";

// These tests exercise database transactions only. Reward delivery is not part
// of booking atomicity and is kept out of this fixture.
vi.mock("../src/modules/reward/reward.service", () => ({
  default: { grant: vi.fn(async () => ({})) },
}));

const DAY_MS = 24 * 60 * 60 * 1000;

describe("booking creation transaction integrity", () => {
  const run = Math.random().toString(36).slice(2, 9);
  const userIds: string[] = [];
  const venueIds: string[] = [];
  const templateIds: string[] = [];
  let ownerId = "";
  let citizenIds: string[] = [];

  const directStart = new Date(Date.now() + 45 * DAY_MS);
  const directEnd = new Date(directStart.getTime() + 6 * 60 * 60 * 1000);
  const packageStart = new Date(Date.now() + 75 * DAY_MS);
  const packageEnd = new Date(packageStart.getTime() + 6 * 60 * 60 * 1000);

  async function makeVenue(name: string) {
    const venue = await prisma.venue.create({
      data: {
        mayorId: ownerId,
        category: "indoor",
        name: `${name} ${run}`,
        description: "Synthetic venue for booking transaction tests",
        capacity: 100,
        price: 1000,
        billingRate: "daily",
        address: "1 Test Street",
        city: "Manila",
        country: "Philippines",
        status: "available",
      },
    });
    venueIds.push(venue.id);
    return venue;
  }

  async function makePackage(venueId: string) {
    const template = await prisma.eventTemplate.create({
      data: {
        ownerId,
        name: `Atomic package ${run}`,
        description: "Synthetic package for booking transaction tests",
        category: "social",
        targetCity: "Manila",
        targetCountry: "Philippines",
        isPublic: true,
        status: "published",
      },
    });
    templateIds.push(template.id);
    await prisma.eventTemplateVenue.create({
      data: {
        templateId: template.id,
        venueId,
        matched: true,
        matchRequestStatus: "accepted",
      },
    });
    return template;
  }

  async function rejectedAttemptLeavesNoRows(
    userId: string,
    venueId: string,
    startAt: Date,
    endAt: Date,
    attemptStartedAt: Date,
  ) {
    const events = await prisma.event.findMany({
      where: { clientId: userId, organizerId: ownerId, startAt, endAt },
      select: { id: true },
    });
    expect(events).toHaveLength(0);

    const bookings = await prisma.booking.findMany({
      where: { userId, startAt, endAt },
      select: { id: true },
    });
    expect(bookings).toHaveLength(0);

    const venueLines = await prisma.eventVenueTransaction.findMany({
      where: {
        venueId,
        event: { clientId: userId, organizerId: ownerId, startAt, endAt },
      },
      select: { id: true },
    });
    expect(venueLines).toHaveLength(0);

    const invoices = await prisma.invoice.findMany({
      where: { payerId: userId, createdAt: { gte: attemptStartedAt } },
      select: { id: true },
    });
    expect(invoices).toHaveLength(0);

    const payments = await prisma.payment.findMany({
      where: {
        invoice: { payerId: userId, createdAt: { gte: attemptStartedAt } },
      },
      select: { id: true },
    });
    expect(payments).toHaveLength(0);
  }

  beforeAll(async () => {
    const owner = await prisma.user.create({
      data: {
        email: `booking_atomic_owner_${run}@test.com`,
        password: "test-hash",
        name: "Atomic Booking Venue Owner",
        roleType: ["eventFoxer", "venueFoxer"],
        isEmailVerified: true,
      },
    });
    userIds.push(owner.id);
    const citizens = await Promise.all(
      ["a", "b"].map((suffix) =>
        prisma.user.create({
          data: {
            email: `booking_atomic_${suffix}_${run}@test.com`,
            password: "test-hash",
            name: `Atomic Booking Citizen ${suffix.toUpperCase()}`,
            isEmailVerified: true,
          },
        }),
      ),
    );
    ownerId = owner.id;
    citizenIds = citizens.map((citizen) => citizen.id);
    userIds.push(...citizenIds);

    const directVenue = await makeVenue("Direct Atomic Hall");
    const packageVenue = await makeVenue("Package Atomic Hall");
    await makePackage(packageVenue.id);
    expect(directVenue.id).toBe(venueIds[0]);
  });

  afterAll(async () => {
    const invoices = await prisma.invoice.findMany({
      where: { payerId: { in: userIds } },
      select: { id: true },
    });
    const invoiceIds = invoices.map((invoice) => invoice.id);
    const events = await prisma.event.findMany({
      where: { clientId: { in: userIds } },
      select: { id: true },
    });
    const eventIds = events.map((event) => event.id);
    const bookings = await prisma.booking.findMany({
      where: { userId: { in: userIds } },
      select: { id: true },
    });
    const bookingIds = bookings.map((booking) => booking.id);

    if (templateIds.length) {
      await prisma.auditLog.deleteMany({
        where: { targetId: { in: templateIds } },
      });
      await prisma.eventTemplateVenue.deleteMany({
        where: { templateId: { in: templateIds } },
      });
    }
    if (invoiceIds.length) {
      await prisma.payment.deleteMany({
        where: { invoiceId: { in: invoiceIds } },
      });
      await prisma.invoiceItem.deleteMany({
        where: { invoiceId: { in: invoiceIds } },
      });
      await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    }
    if (bookingIds.length) {
      await prisma.bookingAttendee.deleteMany({
        where: { bookingId: { in: bookingIds } },
      });
    }
    if (eventIds.length) {
      await prisma.eventAssetTransaction.deleteMany({
        where: { eventId: { in: eventIds } },
      });
      await prisma.eventServiceTransaction.deleteMany({
        where: { eventId: { in: eventIds } },
      });
      await prisma.eventVenueTransaction.deleteMany({
        where: { eventId: { in: eventIds } },
      });
    }
    if (bookingIds.length) {
      await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
    }
    if (eventIds.length) {
      await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    }
    if (templateIds.length) {
      await prisma.eventTemplate.deleteMany({
        where: { id: { in: templateIds } },
      });
    }
    if (venueIds.length) {
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } });
    }
    if (userIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
  });

  it("keeps concurrent direct Venue booking rows all-or-none", async () => {
    const venueId = venueIds[0];
    const attemptStartedAt = new Date();
    const outcomes = await Promise.all(
      citizenIds.map(async (userId) => {
        try {
          const booking = await BookingSvc.createBooking({
            userId,
            venueId,
            startDate: directStart,
            endDate: directEnd,
            guestCount: 2,
          });
          return { userId, booking };
        } catch (error) {
          return { userId, error };
        }
      }),
    );
    const winners = outcomes.filter(
      (
        outcome,
      ): outcome is Extract<(typeof outcomes)[number], { booking: unknown }> =>
        "booking" in outcome,
    );
    const losers = outcomes.filter(
      (
        outcome,
      ): outcome is Extract<(typeof outcomes)[number], { error: unknown }> =>
        "error" in outcome,
    );

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].error).toMatchObject({
      status: 409,
      code: "AVAILABILITY_CONFLICT",
    });

    const events = await prisma.event.findMany({
      where: {
        clientId: { in: citizenIds },
        organizerId: ownerId,
        startAt: directStart,
        endAt: directEnd,
      },
      select: { id: true, clientId: true },
    });
    expect(events).toHaveLength(1);
    const bookings = await prisma.booking.findMany({
      where: {
        userId: { in: citizenIds },
        startAt: directStart,
        endAt: directEnd,
      },
      select: { id: true, userId: true },
    });
    expect(bookings).toHaveLength(1);
    expect(bookings[0].userId).toBe(winners[0].userId);

    const lines = await prisma.eventVenueTransaction.findMany({
      where: { eventId: events[0].id, venueId },
    });
    expect(lines).toHaveLength(1);
    expect(lines[0].bookingId).toBe(bookings[0].id);

    const invoiceItems = await prisma.invoiceItem.findMany({
      where: {
        sourceType: "booking",
        sourceId: { in: bookings.map((booking) => booking.id) },
      },
      select: { invoiceId: true, sourceId: true },
    });
    expect(invoiceItems).toHaveLength(1);
    const payments = await prisma.payment.findMany({
      where: { invoiceId: invoiceItems[0].invoiceId },
    });
    expect(payments).toHaveLength(1);
    expect(payments[0].status).toBe("pending");

    await rejectedAttemptLeavesNoRows(
      losers[0].userId,
      venueId,
      directStart,
      directEnd,
      attemptStartedAt,
    );
  });

  it("keeps concurrent Package booking rows all-or-none", async () => {
    const packageVenueId = venueIds[1];
    const templateId = templateIds[0];
    const attemptStartedAt = new Date();
    const outcomes = await Promise.all(
      citizenIds.map(async (userId) => {
        try {
          const result = await BookingSvc.bookFromTemplate({
            userId,
            templateId,
            guestCount: 2,
            startAt: packageStart,
            endAt: packageEnd,
          });
          return { userId, result };
        } catch (error) {
          return { userId, error };
        }
      }),
    );
    const winners = outcomes.filter(
      (
        outcome,
      ): outcome is Extract<(typeof outcomes)[number], { result: unknown }> =>
        "result" in outcome,
    );
    const losers = outcomes.filter(
      (
        outcome,
      ): outcome is Extract<(typeof outcomes)[number], { error: unknown }> =>
        "error" in outcome,
    );

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].error).toMatchObject({
      status: 409,
      code: "AVAILABILITY_CONFLICT",
    });

    const events = await prisma.event.findMany({
      where: {
        clientId: { in: citizenIds },
        organizerId: ownerId,
        templateId,
        startAt: packageStart,
        endAt: packageEnd,
      },
      select: { id: true, clientId: true },
    });
    expect(events).toHaveLength(1);
    const bookings = await prisma.booking.findMany({
      where: {
        userId: { in: citizenIds },
        startAt: packageStart,
        endAt: packageEnd,
      },
      select: { id: true, userId: true },
    });
    expect(bookings).toHaveLength(1);
    expect(bookings[0].userId).toBe(winners[0].userId);

    const lines = await prisma.eventVenueTransaction.findMany({
      where: { eventId: events[0].id, venueId: packageVenueId },
    });
    expect(lines).toHaveLength(1);
    expect(lines[0].bookingId).toBe(bookings[0].id);

    const invoiceItems = await prisma.invoiceItem.findMany({
      where: {
        sourceType: "booking",
        sourceId: { in: bookings.map((booking) => booking.id) },
      },
      select: { invoiceId: true, sourceId: true },
    });
    expect(invoiceItems).toHaveLength(1);
    const payments = await prisma.payment.findMany({
      where: { invoiceId: invoiceItems[0].invoiceId },
    });
    expect(payments).toHaveLength(1);
    expect(payments[0].status).toBe("pending");

    await rejectedAttemptLeavesNoRows(
      losers[0].userId,
      packageVenueId,
      packageStart,
      packageEnd,
      attemptStartedAt,
    );
  });
});
