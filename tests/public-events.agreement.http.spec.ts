import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import type { SystemRole } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";
import PublicAgreementSvc from "../src/modules/public-agreement/public-agreement.service";
import PaymentSvc from "../src/modules/payment/payment.service";

/**
 * The venue owner, and for a package the Event Foxer, agree before an event
 * goes public, and payment waits for it (api#578).
 */
describe("public event agreement (HTTP)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  type Person = { id: string; email: string; systemRole: SystemRole };
  let mayor: Person, foxer: Person, citizen: Person, other: Person;
  let venueId: string, templateId: string, eventId: string, bookingId: string;
  const HOUR = 3_600_000;
  const startAt = new Date(Date.now() + 10 * 24 * HOUR);
  const endAt = new Date(startAt.getTime() + 6 * HOUR);
  const listing = {
    visibility: "public",
    name: `Open night ${run}`,
    description: "Come along",
    openSpots: 4,
  };

  const makeUser = (name: string) =>
    prisma.user.create({
      data: {
        email: `agree_${name}_${run}@test.com`,
        password: "pw",
        name: `${name[0].toUpperCase()}${name.slice(1)} Person`,
        isEmailVerified: true,
      },
      select: { id: true, email: true, systemRole: true },
    });
  const auth = (u: Person) =>
    `Bearer ${createTestToken(u.id, u.email, [], u.systemRole)}`;
  const visibility = (body: object) =>
    request(app)
      .put(`/api/v1/bookings/${bookingId}/visibility`)
      .set("Authorization", auth(citizen))
      .send(body);
  const mine = (u: Person) =>
    request(app).get("/api/v1/public-agreements").set("Authorization", auth(u));
  const act = (u: Person, id: string, what: string, body: object = {}) =>
    request(app)
      .post(`/api/v1/public-agreements/${id}/${what}`)
      .set("Authorization", auth(u))
      .send(body);
  const view = (u: Person = citizen) =>
    request(app)
      .get(`/api/v1/public-agreements/booking/${bookingId}`)
      .set("Authorization", auth(u));
  const accept = (u: Person = citizen) =>
    request(app)
      .post(`/api/v1/public-agreements/booking/${bookingId}/accept`)
      .set("Authorization", auth(u));
  const rowOf = (u: Person) =>
    prisma.publicEventAgreement.findFirst({
      where: { bookingId, partyId: u.id },
    });
  const stored = () =>
    prisma.bookingPublicListing.findUnique({ where: { bookingId } });
  const notes = (u: Person, type: string) =>
    prisma.notification.findMany({ where: { userId: u.id, type } });
  const listed = async () =>
    (
      await request(app)
        .get("/api/v1/bookings/public?limit=50")
        .set("Authorization", auth(other))
    ).body.data.map((e: { id: string }) => e.id);
  const asPackage = (on: boolean) =>
    prisma.event.update({
      where: { id: eventId },
      data: { templateId: on ? templateId : null },
    });

  beforeAll(async () => {
    mayor = await makeUser("mayor");
    foxer = await makeUser("foxer");
    citizen = await makeUser("citizen");
    other = await makeUser("other");
    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: mayor.id,
          category: "indoor",
          name: `Agreement hall ${run}`,
          description: "d",
          capacity: 20,
          price: 1000,
          billingRate: "daily",
          address: "3 Owner Street",
          city: "Cebu City",
          country: "Philippines",
          status: "available",
        },
      })
    ).id;
    templateId = (
      await prisma.eventTemplate.create({
        data: {
          ownerId: foxer.id,
          name: `Package ${run}`,
          description: "d",
          category: "social",
        },
      })
    ).id;
    eventId = (
      await prisma.event.create({
        data: {
          clientId: citizen.id,
          organizerId: foxer.id,
          name: `Agreement ${run}`,
          description: "d",
          eventCategory: "other",
          startAt,
          endAt,
          guestCount: 8,
          totalAmount: 100,
          requestStatus: "approved",
        },
      })
    ).id;
    bookingId = (
      await prisma.booking.create({
        data: {
          eventId,
          userId: citizen.id,
          guestCount: 8,
          totalAmount: 100,
          status: "pending",
          startAt,
          endAt,
        },
      })
    ).id;
    await prisma.eventVenueTransaction.create({
      data: {
        eventId,
        bookingId,
        venueId,
        providerId: mayor.id,
        agreedPrice: 100,
        status: "approved",
      },
    });
  });

  beforeEach(async () => {
    process.env.PUBLIC_EVENTS = "true";
    delete process.env.PUBLIC_AGREEMENT_HOURS;
    await prisma.notification.deleteMany({
      where: { userId: { in: [mayor.id, foxer.id, citizen.id, other.id] } },
    });
    await prisma.publicEventAgreement.deleteMany({ where: { bookingId } });
    await prisma.bookingPublicListing.deleteMany({ where: { bookingId } });
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "pending", expiresAt: null },
    });
    // A cancelled booking cancels its venue line too.
    await prisma.eventVenueTransaction.updateMany({
      where: { bookingId },
      data: { status: "approved" },
    });
    await asPackage(false);
  });

  afterAll(async () => {
    delete process.env.PUBLIC_EVENTS;
    await prisma.notification.deleteMany({
      where: { userId: { in: [mayor.id, foxer.id, citizen.id, other.id] } },
    });
    await prisma.publicEventAgreement.deleteMany({ where: { bookingId } });
    await prisma.bookingPublicListing.deleteMany({ where: { bookingId } });
    await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: { eventId } });
    await prisma.event.delete({ where: { id: eventId } });
    await prisma.eventTemplate.delete({ where: { id: templateId } });
    await prisma.venue.delete({ where: { id: venueId } });
    await prisma.user.deleteMany({
      where: { id: { in: [mayor.id, foxer.id, citizen.id, other.id] } },
    });
  });

  it("asks the venue owner; not listed or payable until they agree", async () => {
    expect((await visibility(listing)).status).toBe(200);

    const row = await rowOf(mayor);
    expect(row).toMatchObject({ role: "venue_owner", status: "pending" });
    expect(row!.deadlineAt.getTime()).toBeGreaterThan(Date.now() + 23 * HOUR);
    expect(await notes(mayor, "PUBLIC_EVENT_AGREEMENT_REQUESTED")).toHaveLength(
      1,
    );
    expect((await stored())!.agreedAt).toBeNull();
    expect(await listed()).not.toContain(bookingId);

    await expect(
      PaymentSvc.createPaymentIntent(
        { bookingId, description: "test" },
        { userId: citizen.id },
      ),
    ).rejects.toMatchObject({ code: "AWAITING_AGREEMENT" });

    const req = await mine(mayor);
    expect(req.status).toBe(200);
    expect(req.body.data).toEqual([
      expect.objectContaining({
        id: row!.id,
        bookingId,
        role: "venue_owner",
        citizenFirstName: "Citizen",
        eventName: `Agreement ${run}`,
        venueName: `Agreement hall ${run}`,
        guestCount: 8,
        listing: expect.objectContaining({ openSpots: 4 }),
      }),
    ]);
    expect((await mine(other)).body.data).toEqual([]);
  });

  it("lists it and opens the time to pay once the owner agrees", async () => {
    await visibility(listing);
    const row = await rowOf(mayor);
    expect((await act(other, row!.id, "agree")).status).toBe(404);

    const res = await act(mayor, row!.id, "agree");
    expect(res.status).toBe(200);
    const after = await stored();
    expect(after!.agreedAt).toBeInstanceOf(Date);
    expect(after!.payBy!.getTime()).toBeGreaterThan(Date.now() + 23 * HOUR);
    const booking = await prisma.booking.findUnique({
      where: { id: bookingId },
    });
    expect(booking!.expiresAt!.getTime()).toBe(after!.payBy!.getTime());
    expect(await notes(citizen, "PUBLIC_EVENT_AGREED")).toHaveLength(1);
    // Listed once it is paid too (api#566).
    expect(await listed()).not.toContain(bookingId);
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "confirmed" },
    });
    expect(await listed()).toContain(bookingId);
    expect((await view()).body.data).toMatchObject({ status: "agreed" });

    const twice = await act(mayor, row!.id, "agree");
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe("ALREADY_ANSWERED");
  });

  it("needs the Event Foxer too for a package", async () => {
    await asPackage(true);
    await visibility(listing);
    const venue = await rowOf(mayor);
    const pkg = await rowOf(foxer);
    expect(pkg).toMatchObject({ role: "event_foxer", status: "pending" });

    await act(mayor, venue!.id, "agree");
    expect((await stored())!.agreedAt).toBeNull();
    await act(foxer, pkg!.id, "agree");
    expect((await stored())!.agreedAt).toBeInstanceOf(Date);
  });

  it("makes it private when the owner declines, and says why", async () => {
    await visibility(listing);
    const row = await rowOf(mayor);
    const res = await act(mayor, row!.id, "decline", {
      reason: "We close early that night",
    });
    expect(res.status).toBe(200);
    expect(await stored()).toBeNull();
    const [note] = await notes(citizen, "PUBLIC_EVENT_AGREEMENT_DECLINED");
    expect(note.message).toContain("We close early that night");
    expect((await view()).body.data).toMatchObject({
      status: "declined",
      parties: [
        expect.objectContaining({
          role: "venue_owner",
          status: "declined",
          reason: "We close early that night",
        }),
      ],
    });
  });

  it("lets the owner propose changed terms the citizen accepts; others are asked again", async () => {
    await asPackage(true);
    await visibility(listing);
    const venue = await rowOf(mayor);
    const pkg = await rowOf(foxer);
    await act(foxer, pkg!.id, "agree");

    expect((await act(mayor, venue!.id, "counter", {})).status).toBe(400);
    const tooMany = await act(mayor, venue!.id, "counter", { openSpots: 99 });
    expect(tooMany.body.code).toBe("TOO_MANY_OPEN_SPOTS");

    const res = await act(mayor, venue!.id, "counter", {
      openSpots: 2,
      notes: "Side entrance only",
    });
    expect(res.status).toBe(200);
    expect(
      await notes(citizen, "PUBLIC_EVENT_AGREEMENT_COUNTERED"),
    ).toHaveLength(1);
    expect((await view()).body.data).toMatchObject({
      status: "countered",
      parties: expect.arrayContaining([
        expect.objectContaining({
          role: "venue_owner",
          status: "countered",
          proposedOpenSpots: 2,
          proposedNotes: "Side entrance only",
        }),
      ]),
    });
    expect((await accept(other)).status).toBe(404);

    expect((await accept()).status).toBe(200);
    expect(await stored()).toMatchObject({
      openSpots: 2,
      notes: "Side entrance only",
      agreedAt: null,
    });
    expect((await rowOf(mayor))!.status).toBe("agreed");
    // The Event Foxer agreed to the old terms, so they are asked again.
    expect((await rowOf(foxer))!.status).toBe("pending");

    await act(foxer, pkg!.id, "agree");
    expect((await stored())!.agreedAt).toBeInstanceOf(Date);
    await prisma.booking.update({
      where: { id: bookingId },
      data: { status: "confirmed" },
    });
    const detail = await request(app)
      .get(`/api/v1/bookings/public/${bookingId}`)
      .set("Authorization", auth(other));
    expect(detail.body.data).toMatchObject({
      spotsLeft: 2,
      houseRules: "Side entrance only",
    });
  });

  it("asks again when the citizen changes the terms after agreement", async () => {
    await visibility(listing);
    await act(mayor, (await rowOf(mayor))!.id, "agree");
    expect((await stored())!.agreedAt).toBeInstanceOf(Date);

    await visibility({ ...listing, openSpots: 3 });
    expect((await stored())!.agreedAt).toBeNull();
    expect((await rowOf(mayor))!.status).toBe("pending");

    // Saving the same terms again asks nobody.
    await prisma.notification.deleteMany({ where: { userId: mayor.id } });
    await visibility({ ...listing, openSpots: 3 });
    expect(await notes(mayor, "PUBLIC_EVENT_AGREEMENT_REQUESTED")).toHaveLength(
      0,
    );
  });

  it("drops what was waiting when the citizen goes private", async () => {
    await visibility(listing);
    await visibility({ visibility: "private" });
    expect(await rowOf(mayor)).toBeNull();
  });

  it("needs no agreement when the citizen owns the venue", async () => {
    await prisma.venue.update({
      where: { id: venueId },
      data: { mayorId: citizen.id },
    });
    try {
      await visibility(listing);
      expect(await rowOf(citizen)).toBeNull();
      expect((await stored())!.agreedAt).toBeInstanceOf(Date);
    } finally {
      await prisma.venue.update({
        where: { id: venueId },
        data: { mayorId: mayor.id },
      });
    }
  });

  it("asks nobody while public events are off", async () => {
    process.env.PUBLIC_EVENTS = "false";
    await visibility(listing);
    expect(await rowOf(mayor)).toBeNull();
    expect((await view()).status).toBe(404);
    expect((await mine(mayor)).body.data).toEqual([]);
  });

  describe("deadlines", () => {
    it("reminds once, then counts no answer as a decline", async () => {
      await visibility(listing);
      const row = await rowOf(mayor);
      // 13 hours after asking: past the 12-hour reminder.
      const later = new Date(row!.deadlineAt.getTime() - 11 * HOUR);
      expect((await PublicAgreementSvc.sweep(later)).reminded).toBe(1);
      expect((await PublicAgreementSvc.sweep(later)).reminded).toBe(0);
      expect(
        await notes(mayor, "PUBLIC_EVENT_AGREEMENT_REMINDER"),
      ).toHaveLength(1);

      const late = await act(mayor, row!.id, "agree");
      expect(late.status).toBe(200);
      // A fresh request, then the deadline passes with no answer.
      await visibility({ ...listing, openSpots: 2 });
      const fresh = await rowOf(mayor);
      const past = new Date(fresh!.deadlineAt.getTime() + 60_000);
      expect((await PublicAgreementSvc.sweep(past)).expired).toBe(1);
      expect((await rowOf(mayor))!.status).toBe("expired");
      expect(await stored()).toBeNull();
      expect(
        await notes(citizen, "PUBLIC_EVENT_AGREEMENT_EXPIRED"),
      ).toHaveLength(1);
      const tooLate = await act(mayor, fresh!.id, "agree");
      expect(tooLate.status).toBe(409);
    });

    it("cancels an unpaid booking once the time to pay is over", async () => {
      await visibility(listing);
      await act(mayor, (await rowOf(mayor))!.id, "agree");
      const { payBy } = (await stored())!;

      const summary = await PublicAgreementSvc.sweep(
        new Date(payBy!.getTime() + 60_000),
      );
      expect(summary.lapsed).toBe(1);
      expect(
        (await prisma.booking.findUnique({ where: { id: bookingId } }))!.status,
      ).toBe("cancelled");
      expect(await notes(citizen, "PUBLIC_EVENT_PAY_LAPSED")).toHaveLength(1);
    });

    /** Runs `check` while the booking has a payment left pending for 2 hours. */
    const withOldPayment = async (check: () => Promise<void>) => {
      const invoice = await prisma.invoice.create({
        data: {
          payerId: citizen.id,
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
      try {
        await check();
      } finally {
        await prisma.payment.deleteMany({ where: { invoiceId: invoice.id } });
        await prisma.invoice.delete({ where: { id: invoice.id } });
      }
    };
    const status = async () =>
      (await prisma.booking.findUnique({ where: { id: bookingId } }))!.status;

    it("keeps a declined booking for the time to decide, then cancels it", async () => {
      await visibility(listing);
      await act(mayor, (await rowOf(mayor))!.id, "decline", { reason: "No" });
      const [note] = await notes(citizen, "PUBLIC_EVENT_AGREEMENT_DECLINED");
      expect(note.message).toContain("or ask again, by");
      const { decideBy } = (await view()).body.data;
      expect(new Date(decideBy).getTime()).toBeGreaterThan(
        Date.now() + 23 * HOUR,
      );

      // The old payment doesn't take the booking away meanwhile.
      await withOldPayment(async () => {
        await PaymentSvc.sweepExpiredPayments();
        expect(await status()).toBe("pending");
      });
      // Nor does the agreement sweep, until the time is over.
      expect(
        (await PublicAgreementSvc.sweep(new Date(Date.now() + HOUR))).undecided,
      ).toBe(0);
      expect(await status()).toBe("pending");

      const summary = await PublicAgreementSvc.sweep(
        new Date(new Date(decideBy).getTime() + 60_000),
      );
      expect(summary.undecided).toBe(1);
      expect(await status()).toBe("cancelled");
      expect(await notes(citizen, "PUBLIC_EVENT_DECIDE_LAPSED")).toHaveLength(
        1,
      );
    });

    it("keeps a booking nobody answered for, and asking again starts over", async () => {
      await visibility(listing);
      const row = await rowOf(mayor);
      const past = new Date(row!.deadlineAt.getTime() + 60_000);
      expect((await PublicAgreementSvc.sweep(past)).expired).toBe(1);
      expect((await rowOf(mayor))!.answeredAt).toEqual(past);
      expect((await view()).body.data.status).toBe("expired");

      await withOldPayment(async () => {
        await PaymentSvc.sweepExpiredPayments();
        expect(await status()).toBe("pending");
        // Asking again works: everyone is asked afresh.
        expect((await visibility(listing)).status).toBe(200);
      });
      expect((await rowOf(mayor))!.status).toBe("pending");
      expect((await view()).body.data).toMatchObject({
        status: "waiting",
        decideBy: null,
      });
      // Long after the first deadline, the fresh request still waits.
      expect(
        (await PublicAgreementSvc.sweep(new Date(past.getTime() + 2 * HOUR)))
          .undecided,
      ).toBe(0);
      expect(await status()).toBe("pending");
    });

    it("lets the payment sweep take it once the time to decide is over", async () => {
      await visibility(listing);
      await act(mayor, (await rowOf(mayor))!.id, "decline");
      // Ended 25 hours ago, and the agreement sweep never ran (public events
      // switched off meanwhile): the date isn't held for ever.
      await prisma.publicEventAgreement.updateMany({
        where: { bookingId },
        data: { answeredAt: new Date(Date.now() - 25 * HOUR) },
      });
      await withOldPayment(async () => {
        await PaymentSvc.sweepExpiredPayments();
        expect(await status()).toBe("cancelled");
      });
    });

    it("one no ends a package request for the other party too", async () => {
      await asPackage(true);
      await visibility(listing);
      await act(mayor, (await rowOf(mayor))!.id, "decline");
      expect(await rowOf(foxer)).toBeNull();
      const fresh = await rowOf(mayor);
      // The Event Foxer's deadline passing later says nothing more.
      await PublicAgreementSvc.sweep(
        new Date(fresh!.deadlineAt.getTime() + 60_000),
      );
      expect(
        await notes(citizen, "PUBLIC_EVENT_AGREEMENT_EXPIRED"),
      ).toHaveLength(0);
    });

    it("keeps a booking waiting on the owner from lapsing", async () => {
      await visibility(listing);
      const invoice = await prisma.invoice.create({
        data: {
          payerId: citizen.id,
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
      try {
        await PaymentSvc.sweepExpiredPayments();
        expect(
          (await prisma.booking.findUnique({ where: { id: bookingId } }))!
            .status,
        ).toBe("pending");
      } finally {
        await prisma.payment.deleteMany({ where: { invoiceId: invoice.id } });
        await prisma.invoice.delete({ where: { id: invoice.id } });
      }
    });
  });
});
