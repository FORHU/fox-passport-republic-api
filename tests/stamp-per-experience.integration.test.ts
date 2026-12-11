import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/utils/prisma";
import BookingSvc from "../src/modules/booking/booking.service";
import PassportSvc from "../src/modules/passport/passport.service";
import InvitationSvc from "../src/modules/invitation/invitation.service";
import MilestoneRepo from "../src/modules/milestone/milestone.repository";

/** A passport stamp per experience, at a Venue or a Place (api#522). */
describe("a passport stamp", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const DAY = 86_400_000;
  const startAt = new Date(Date.now() - 2 * DAY);
  const endAt = new Date(startAt.getTime() + DAY / 4);
  let host = "";
  let guest = "";
  let venue = "";
  let place = "";

  const makeUser = async (name: string) =>
    (
      await prisma.user.create({
        data: {
          email: `stamp-${name}-${run}@test.com`,
          username: `stamp_${name}_${run}`,
          password: "pw",
          name,
        },
      })
    ).id;

  const makeEvent = async (over: object = {}) =>
    (
      await prisma.event.create({
        data: {
          clientId: host,
          organizerId: host,
          name: "Stamp night",
          description: "A night",
          eventCategory: "social",
          startAt,
          endAt,
          guestCount: 4,
          totalAmount: 1000,
          ...over,
        },
      })
    ).id;

  const venueLine = (eventId: string) =>
    prisma.eventVenueTransaction.create({
      data: {
        eventId,
        venueId: venue,
        providerId: host,
        agreedPrice: 1000,
        status: "approved",
      },
    });

  const makeBooking = async (eventId: string, over: object = {}) =>
    (
      await prisma.booking.create({
        data: {
          eventId,
          userId: guest,
          guestCount: 1,
          totalAmount: 500,
          status: "completed",
          checkedIn: true,
          startAt,
          endAt,
          ticketCode: `STMP-${Math.random().toString(36).slice(2, 10)}`,
          ...over,
        },
      })
    ).id;

  const stampOf = (bookingId: string) =>
    prisma.passportStamp.findFirst({ where: { bookingId, forGuest: false } });

  beforeAll(async () => {
    host = await makeUser("host");
    guest = await makeUser("guest");
    venue = (
      await prisma.venue.create({
        data: {
          mayorId: host,
          category: "indoor",
          name: `Stamp Hall ${run}`,
          description: "A hall",
          capacity: 100,
          price: 1000,
          billingRate: "daily",
          address: "1 Test Street",
          city: "Manila",
          country: "Philippines",
          status: "available",
        },
      })
    ).id;
    place = (
      await prisma.place.create({
        data: {
          creatorId: host,
          name: `Garcia garden ${run}`,
          city: "Cebu City",
          addressLine: "12 Private Lane",
          lat: 10.3,
          lng: 123.9,
        },
      })
    ).id;
  });

  afterAll(async () => {
    await prisma.passportStamp.deleteMany({
      where: { booking: { userId: guest } },
    });
    await prisma.eventVenueTransaction.deleteMany({
      where: { providerId: host },
    });
    await prisma.booking.deleteMany({ where: { userId: guest } });
    await prisma.event.deleteMany({ where: { organizerId: host } });
    await prisma.place.deleteMany({ where: { creatorId: host } });
    await prisma.venue.deleteMany({ where: { mayorId: host } });
    await prisma.passport.deleteMany({
      where: { userId: { in: [host, guest] } },
    });
    await prisma.user.deleteMany({ where: { id: { in: [host, guest] } } });
  });

  it("at a Venue names the experience and a snapshot of the venue", async () => {
    const eventId = await makeEvent();
    await venueLine(eventId);
    const bookingId = await makeBooking(eventId);
    await PassportSvc.issueStamp(bookingId);

    expect(await stampOf(bookingId)).toMatchObject({
      eventId,
      venueId: venue,
      placeId: null,
      locationType: "venue",
      locationName: `Stamp Hall ${run}`,
      locationCity: "Manila",
    });
  });

  it("at a Place names the Place, with its city and never its address", async () => {
    const eventId = await makeEvent({ placeId: place });
    const bookingId = await makeBooking(eventId);
    await PassportSvc.issueStamp(bookingId);

    const stamp = await stampOf(bookingId);
    expect(stamp).toMatchObject({
      eventId,
      venueId: null,
      placeId: place,
      locationType: "place",
      locationName: `Garcia garden ${run}`,
      locationCity: "Cebu City",
      location: "Cebu City, Philippines",
    });
    expect(JSON.stringify(stamp)).not.toContain("Private Lane");
  });

  it("keeps its snapshot when the Place is renamed later", async () => {
    const eventId = await makeEvent({ placeId: place });
    const bookingId = await makeBooking(eventId);
    await PassportSvc.issueStamp(bookingId);
    await prisma.place.update({
      where: { id: place },
      data: { name: "Renamed garden" },
    });
    expect((await stampOf(bookingId))?.locationName).toBe(
      `Garcia garden ${run}`,
    );
    await prisma.place.update({
      where: { id: place },
      data: { name: `Garcia garden ${run}` },
    });
  });

  it("is one per Citizen per event, however many bookings", async () => {
    const eventId = await makeEvent();
    await venueLine(eventId);
    const first = await makeBooking(eventId);
    const second = await makeBooking(eventId);
    await PassportSvc.issueStamp(first);
    await PassportSvc.issueStamp(second);
    await PassportSvc.issueStamp(first);

    expect(await prisma.passportStamp.count({ where: { eventId } })).toBe(1);
    expect(await stampOf(second)).toBeNull();
  });

  it("is idempotent when two check-ins land at once", async () => {
    const eventId = await makeEvent();
    await venueLine(eventId);
    const a = await makeBooking(eventId);
    const b = await makeBooking(eventId);
    await Promise.all([
      PassportSvc.issueStamp(a),
      PassportSvc.issueStamp(b),
      PassportSvc.issueStamp(a),
    ]);
    expect(await prisma.passportStamp.count({ where: { eventId } })).toBe(1);
  });

  it("isn't given without a check-in", async () => {
    const eventId = await makeEvent();
    await venueLine(eventId);
    const bookingId = await makeBooking(eventId, { checkedIn: false });
    await PassportSvc.issueStamp(bookingId);
    expect(await stampOf(bookingId)).toBeNull();
  });

  it("isn't given for a cancelled or disputed booking", async () => {
    const eventId = await makeEvent();
    await venueLine(eventId);
    const cancelled = await makeBooking(eventId, { status: "cancelled" });
    const disputed = await makeBooking(eventId, { status: "disputed" });
    await PassportSvc.issueStamp(cancelled);
    await PassportSvc.issueStamp(disputed);
    expect(await stampOf(cancelled)).toBeNull();
    expect(await stampOf(disputed)).toBeNull();
  });

  it("isn't given by an admin's review of an unattended event", async () => {
    const eventId = await makeEvent({ reviewFlaggedAt: new Date() });
    await venueLine(eventId);
    const bookingId = await makeBooking(eventId, {
      status: "confirmed",
      checkedIn: false,
    });
    await BookingSvc.settleForReview(bookingId, "attended", host);

    const settled = await prisma.booking.findUnique({
      where: { id: bookingId },
    });
    expect(settled?.status).toBe("completed");
    expect(await stampOf(bookingId)).toBeNull();
  });

  it("is given by a check-in at the door", async () => {
    const eventId = await makeEvent();
    await venueLine(eventId);
    const bookingId = await makeBooking(eventId, {
      status: "confirmed",
      checkedIn: false,
    });
    await BookingSvc.checkInAndSettle(bookingId, host);
    expect((await stampOf(bookingId))?.eventId).toBe(eventId);
  });

  describe("for each checked-in guest (api#571)", () => {
    const friends: string[] = [];

    const addFriend = async (bookingId: string, over: object = {}) => {
      const userId = await makeUser(`friend${friends.length}`);
      friends.push(userId);
      const row = await prisma.bookingAttendee.create({
        data: {
          bookingId,
          userId,
          firstName: "F",
          lastName: "Friend",
          isDraft: false,
          checkedIn: true,
          ...over,
        },
      });
      return { userId, attendeeId: row.id };
    };
    const stampFor = (attendeeId: string) =>
      prisma.passportStamp.findUnique({ where: { attendeeId } });
    const night = async (booking: object = {}) => {
      const eventId = await makeEvent();
      await venueLine(eventId);
      return { eventId, bookingId: await makeBooking(eventId, booking) };
    };

    afterAll(async () => {
      await prisma.passportStamp.deleteMany({
        where: { passport: { userId: { in: friends } } },
      });
      await prisma.bookingAttendee.deleteMany({
        where: { userId: { in: friends } },
      });
      await prisma.passport.deleteMany({
        where: { userId: { in: friends } },
      });
      await prisma.user.deleteMany({ where: { id: { in: friends } } });
    });

    it("gives the guest their own, beside the booker's, once", async () => {
      const { eventId, bookingId } = await night();
      const friend = await addFriend(bookingId);
      await PassportSvc.issueStamp(bookingId);
      await PassportSvc.issueStamp(bookingId);
      await PassportSvc.stampGuests(bookingId);

      expect(await stampFor(friend.attendeeId)).toMatchObject({
        eventId,
        bookingId,
        forGuest: true,
        xpEarned: 0,
        locationName: `Stamp Hall ${run}`,
      });
      expect((await stampOf(bookingId))?.forGuest).toBe(false);
      expect(await prisma.passportStamp.count({ where: { eventId } })).toBe(2);
    });

    it("still stamps a guest who arrives after the booker's stamp", async () => {
      const { bookingId } = await night();
      await PassportSvc.issueStamp(bookingId);
      const friend = await addFriend(bookingId);
      await PassportSvc.stampGuests(bookingId);
      expect(await stampFor(friend.attendeeId)).not.toBeNull();
    });

    it("stamps nobody before the booking completes", async () => {
      const { bookingId } = await night({ status: "confirmed" });
      const friend = await addFriend(bookingId);
      await PassportSvc.stampGuests(bookingId);
      expect(await stampFor(friend.attendeeId)).toBeNull();
    });

    it("stamps no guest who wasn't checked in, or was taken off", async () => {
      const { bookingId } = await night();
      const absent = await addFriend(bookingId, { checkedIn: false });
      const removed = await addFriend(bookingId, {
        inviteStatus: "cancelled",
      });
      await PassportSvc.stampGuests(bookingId);
      expect(await stampFor(absent.attendeeId)).toBeNull();
      expect(await stampFor(removed.attendeeId)).toBeNull();
    });

    it("stamps no seeded booking", async () => {
      const { bookingId } = await night({ isSeed: true });
      const friend = await addFriend(bookingId);
      await PassportSvc.stampGuests(bookingId);
      expect(await stampFor(friend.attendeeId)).toBeNull();
    });

    it("adds none for a second booking on the same event", async () => {
      const { eventId, bookingId } = await night();
      const friend = await addFriend(bookingId);
      const second = await makeBooking(eventId);
      const again = await prisma.bookingAttendee.create({
        data: {
          bookingId: second,
          userId: friend.userId,
          firstName: "F",
          lastName: "Friend",
          checkedIn: true,
        },
      });
      await PassportSvc.stampGuests(bookingId);
      await PassportSvc.stampGuests(second);
      expect(await stampFor(again.id)).toBeNull();
    });

    it("waits for a guest's account, then stamps when their email is linked", async () => {
      const { bookingId } = await night();
      const email = `stamp-later-${run}@test.com`;
      const row = await prisma.bookingAttendee.create({
        data: {
          bookingId,
          email,
          firstName: "L",
          lastName: "Later",
          isDraft: false,
          checkedIn: true,
        },
      });
      await PassportSvc.stampGuests(bookingId);
      expect(await stampFor(row.id)).toBeNull();

      const later = await prisma.user.create({
        data: { email, password: "pw", name: "Later", isEmailVerified: true },
      });
      friends.push(later.id);
      await InvitationSvc.linkVerifiedEmail(later.id);

      expect(await stampFor(row.id)).not.toBeNull();
    });

    it("counts toward no milestone, which pays Tokens", async () => {
      const { bookingId } = await night();
      const friend = await addFriend(bookingId);
      await PassportSvc.stampGuests(bookingId);

      const counted = await MilestoneRepo.getCounters(friend.userId);
      expect(counted.attendedEvents).toBe(0);
      expect(counted.distinctVenues).toBe(0);
    });
  });

  describe("in the database", () => {
    const raw = async (bookingId: string, eventId: string, over: object) => {
      const passport = await prisma.passport.upsert({
        where: { userId: guest },
        create: { userId: guest },
        update: {},
      });
      return prisma.passportStamp.create({
        data: {
          passportId: passport.id,
          bookingId,
          eventId,
          eventName: "Raw",
          eventDate: startAt,
          locationName: "Raw",
          locationCity: "Manila",
          xpEarned: 0,
          locationType: "venue",
          ...over,
        },
      });
    };

    it("needs exactly one of a Venue or a Place", async () => {
      const eventId = await makeEvent();
      const neither = await makeBooking(eventId);
      await expect(raw(neither, eventId, {})).rejects.toThrow();

      const eventId2 = await makeEvent();
      const both = await makeBooking(eventId2);
      await expect(
        raw(both, eventId2, { venueId: venue, placeId: place }),
      ).rejects.toThrow();

      const eventId3 = await makeEvent();
      const mismatched = await makeBooking(eventId3);
      await expect(
        raw(mismatched, eventId3, { placeId: place, locationType: "venue" }),
      ).rejects.toThrow();
    });

    it("refuses a second stamp for one Citizen and event", async () => {
      const eventId = await makeEvent();
      const a = await makeBooking(eventId);
      const b = await makeBooking(eventId);
      await raw(a, eventId, { venueId: venue });
      await expect(raw(b, eventId, { venueId: venue })).rejects.toMatchObject({
        code: "P2002",
      });
    });

    it("keeps a Place that a stamp names from being deleted", async () => {
      await expect(
        prisma.place.delete({ where: { id: place } }),
      ).rejects.toMatchObject({ code: "P2003" });
    });
  });
});
