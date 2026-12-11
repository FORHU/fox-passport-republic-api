import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RoleType } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import MatchRequestSvc, {
  QUOTE_WINDOW_MS,
} from "../src/modules/match-request/match-request.service";
import PaymentSvc from "../src/modules/payment/payment.service";

/**
 * Quotations (api#526, v1): the Foxer prices a venue or own-idea request with
 * their own services and gear (and the request's venue at its own price);
 * the Citizen accepts or declines; a declined or expired quotation goes back
 * to the Foxer; only an accepted one is paid, as it was sent.
 */
describe("a quotation", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const DAY = 86_400_000;
  // Each request on its own day: paying reserves the listings' dates.
  let day = 40;
  // Three days apart: a Foxer booked in another city needs the day before
  // and after to travel (AvailabilitySvc).
  const nextStart = () => new Date(Date.now() + (day += 3) * DAY);
  const ids = {
    client: "",
    foxer: "",
    mayor: "",
    other: "",
    venue: "",
    place: "",
    service: "",
    paused: "",
    gear: "",
    othersService: "",
  };

  // Only a Citizen sends and only an Event Foxer receives (api#608).
  const makeUser = async (name: string, roleType: RoleType[] = []) =>
    (
      await prisma.user.create({
        data: {
          email: `mq-${name}-${run}@test.com`,
          username: `mq_${name}_${run}`,
          password: "pw",
          name,
          isEmailVerified: true,
          roleType,
        },
      })
    ).id;

  const makeService = async (
    ownerId: string,
    status = "available",
    currency = "PHP",
  ) =>
    (
      await prisma.service.create({
        data: {
          ownerId,
          category: "catering",
          name: `Catering ${status} ${run}`,
          description: "desc",
          price: 500,
          billingRate: "hourly",
          // Priced in pesos, as listings in the Philippines are.
          currency,
          status: status as never,
        },
      })
    ).id;

  /** A venue request the Mayor and the Foxer agreed to: awaiting a quotation. */
  const venueRequest = async (startAt = nextStart()) => {
    const r = await MatchRequestSvc.submit(ids.client, {
      foxerId: ids.foxer,
      kind: "venue",
      venueId: ids.venue,
      startAt,
      guestCount: 20,
      note: "A garden dinner",
    });
    await MatchRequestSvc.mayorRespond(r.id, ids.mayor, true);
    await MatchRequestSvc.foxerRespond(r.id, ids.foxer, true);
    return r.id;
  };

  /** An own idea at the Citizen's Place, accepted by the Foxer. */
  const ownIdeaRequest = async (startAt = nextStart()) => {
    const r = await MatchRequestSvc.submit(ids.client, {
      foxerId: ids.foxer,
      kind: "own_idea",
      placeId: ids.place,
      startAt,
      guestCount: 12,
    });
    await MatchRequestSvc.foxerRespond(r.id, ids.foxer, true);
    return r.id;
  };

  const lines = () => [
    { kind: "service" as const, listingId: ids.service, price: 5000 },
    { kind: "asset" as const, listingId: ids.gear, quantity: 2, price: 300 },
  ];

  const state = async (id: string) =>
    (await MatchRequestSvc.get(id, ids.client)).state;

  beforeAll(async () => {
    ids.client = await makeUser("client");
    ids.foxer = await makeUser("foxer", [RoleType.eventFoxer]);
    ids.mayor = await makeUser("mayor");
    ids.other = await makeUser("other");
    ids.venue = (
      await prisma.venue.create({
        data: {
          mayorId: ids.mayor,
          category: "indoor",
          name: `Quote Hall ${run}`,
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
    ids.place = (
      await prisma.place.create({
        data: {
          creatorId: ids.client,
          name: `Garden ${run}`,
          city: "Quezon City",
          addressLine: "2 Private Road",
          lat: 14.6,
          lng: 121,
        },
      })
    ).id;
    ids.service = await makeService(ids.foxer);
    ids.paused = await makeService(ids.foxer, "paused");
    ids.othersService = await makeService(ids.other);
    ids.gear = (
      await prisma.asset.create({
        data: {
          ownerId: ids.foxer,
          category: "audio",
          name: `Speakers ${run}`,
          description: "desc",
          price: 300,
          billingRate: "daily",
          currency: "PHP",
          // Stock: several speakers can be booked at once.
          quantity: 5,
          status: "available",
        },
      })
    ).id;
  });

  afterAll(async () => {
    const users = [ids.client, ids.foxer, ids.mayor, ids.other];
    const bookingIds = (
      await prisma.booking.findMany({
        where: { userId: ids.client },
        select: { id: true },
      })
    ).map((b) => b.id);
    const invoiceIds = (
      await prisma.invoiceItem.findMany({
        where: { sourceId: { in: bookingIds } },
        select: { invoiceId: true },
      })
    ).map((i) => i.invoiceId);
    // Quotations and their lines go with their request (cascade).
    await prisma.matchRequest.deleteMany({ where: { clientId: ids.client } });
    await prisma.payout.deleteMany({ where: { providerId: { in: users } } });
    await prisma.payment.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await prisma.notification.deleteMany({ where: { userId: { in: users } } });
    for (const t of [
      prisma.eventVenueTransaction,
      prisma.eventServiceTransaction,
      prisma.eventAssetTransaction,
    ] as const) {
      await (t as typeof prisma.eventVenueTransaction).deleteMany({
        where: { event: { clientId: ids.client } },
      });
    }
    await prisma.booking.deleteMany({ where: { userId: ids.client } });
    await prisma.event.deleteMany({ where: { clientId: ids.client } });
    await prisma.service.deleteMany({ where: { ownerId: { in: users } } });
    await prisma.asset.deleteMany({ where: { ownerId: { in: users } } });
    await prisma.place.deleteMany({ where: { creatorId: { in: users } } });
    await prisma.venue.deleteMany({ where: { mayorId: { in: users } } });
    await prisma.passport.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  describe("sending", () => {
    it("prices the Foxer's own services and gear, adds the venue at its own price, and snapshots it all", async () => {
      const id = await venueRequest();
      const now = new Date();
      const quote = await MatchRequestSvc.sendQuote(
        id,
        ids.foxer,
        { lines: lines(), note: "Includes setup and cleanup" },
        now,
      );

      expect(quote.status).toBe("sent");
      expect(quote.expiresAt.getTime()).toBe(now.getTime() + QUOTE_WINDOW_MS);
      expect(quote.note).toBe("Includes setup and cleanup");
      const byKind = Object.fromEntries(quote.lines.map((l) => [l.kind, l]));
      expect(byKind.service).toMatchObject({
        serviceId: ids.service,
        providerId: ids.foxer,
        quantity: 1,
      });
      expect(byKind.service.agreedPrice.toNumber()).toBe(5000);
      expect(byKind.asset).toMatchObject({ assetId: ids.gear, quantity: 2 });
      expect(byKind.asset.agreedPrice.toNumber()).toBe(600);
      // The venue agreed through the Mayor: its own price, paid to its Mayor.
      expect(byKind.venue).toMatchObject({
        venueId: ids.venue,
        providerId: ids.mayor,
      });
      expect(byKind.venue.agreedPrice.toNumber()).toBe(1000);
      // No commission on the Foxer's own lines; FoxPassport's fees apply.
      for (const l of quote.lines)
        expect(l.commissionAmount.toNumber()).toBe(0);
      expect(quote.itemsTotal.toNumber()).toBe(6600);
      const sum = quote.lines.reduce(
        (s, l) =>
          s +
          l.agreedPrice.toNumber() +
          l.platformFeeAmount.toNumber() +
          l.processingFeeAmount.toNumber(),
        0,
      );
      expect(quote.totalAmount.toNumber()).toBeCloseTo(sum, 2);
      expect(await state(id)).toBe("quoted");
    });

    it("takes only the Foxer's own bookable listings, once each", async () => {
      const id = await ownIdeaRequest();
      const send = (l: object[]) =>
        MatchRequestSvc.sendQuote(id, ids.foxer, { lines: l as never });
      await expect(
        send([{ kind: "service", listingId: ids.othersService, price: 100 }]),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        send([{ kind: "service", listingId: ids.paused, price: 100 }]),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        send([
          { kind: "service", listingId: ids.service, price: 100 },
          { kind: "service", listingId: ids.service, price: 200 },
        ]),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        send([
          { kind: "service", listingId: ids.service, quantity: 3, price: 1 },
        ]),
      ).rejects.toMatchObject({ status: 400 });
      // An own idea has no venue: it needs at least one line.
      await expect(send([])).rejects.toMatchObject({ status: 400 });
      expect(await state(id)).toBe("awaiting_quote");
    });

    it("refuses a listing priced in another currency than where it happens", async () => {
      const usd = await makeService(ids.foxer, "available", "USD");
      const id = await ownIdeaRequest();
      await expect(
        MatchRequestSvc.sendQuote(id, ids.foxer, {
          lines: [{ kind: "service", listingId: usd, price: 100 }],
        }),
      ).rejects.toMatchObject({ status: 409, code: "CURRENCY_MISMATCH" });
      expect(await state(id)).toBe("awaiting_quote");
    });

    it("is the Foxer's to send, and only while the request waits for one", async () => {
      const id = await ownIdeaRequest();
      await expect(
        MatchRequestSvc.sendQuote(id, ids.other, { lines: lines() }),
      ).rejects.toMatchObject({ status: 404 });
      await MatchRequestSvc.sendQuote(id, ids.foxer, { lines: lines() });
      // Already quoted: one quotation waits at a time.
      await expect(
        MatchRequestSvc.sendQuote(id, ids.foxer, { lines: lines() }),
      ).rejects.toMatchObject({ status: 409, code: "REQUEST_CHANGED" });
    });
  });

  describe("answering", () => {
    it("declined, with a reason: back to the Foxer, who sends a new one; the old one is kept", async () => {
      const id = await ownIdeaRequest();
      await MatchRequestSvc.sendQuote(id, ids.foxer, { lines: lines() });
      await expect(MatchRequestSvc.pay(id, ids.client)).rejects.toMatchObject({
        status: 409,
        code: "QUOTE_REQUIRED",
      });

      await MatchRequestSvc.declineQuote(id, ids.client, "Too expensive");
      expect(await state(id)).toBe("awaiting_quote");
      await MatchRequestSvc.sendQuote(id, ids.foxer, {
        lines: [{ kind: "service", listingId: ids.service, price: 4000 }],
      });

      const { quotes } = await MatchRequestSvc.get(id, ids.client);
      expect(quotes.map((q) => q.status)).toEqual(["sent", "declined"]);
      expect(quotes[1].declineReason).toBe("Too expensive");
      expect(await state(id)).toBe("quoted");
    });

    it("declined without a reason works too", async () => {
      const id = await ownIdeaRequest();
      await MatchRequestSvc.sendQuote(id, ids.foxer, { lines: lines() });
      await MatchRequestSvc.declineQuote(id, ids.client);
      const { quotes } = await MatchRequestSvc.get(id, ids.client);
      expect(quotes[0]).toMatchObject({
        status: "declined",
        declineReason: null,
      });
    });

    it("unanswered for 72 hours: expired by the sweep, back to the Foxer", async () => {
      const id = await ownIdeaRequest();
      const sent = new Date();
      await MatchRequestSvc.sendQuote(id, ids.foxer, { lines: lines() }, sent);
      await MatchRequestSvc.sweep(
        new Date(sent.getTime() + QUOTE_WINDOW_MS - 1000),
      );
      expect(await state(id)).toBe("quoted");

      const result = await MatchRequestSvc.sweep(
        new Date(sent.getTime() + QUOTE_WINDOW_MS + 1000),
      );
      expect(result.quotesExpired).toBeGreaterThanOrEqual(1);
      expect(await state(id)).toBe("awaiting_quote");
      const { quotes } = await MatchRequestSvc.get(id, ids.client);
      expect(quotes[0].status).toBe("expired");
    });

    it("can't be accepted after 72 hours", async () => {
      const id = await ownIdeaRequest();
      const sent = new Date();
      await MatchRequestSvc.sendQuote(id, ids.foxer, { lines: lines() }, sent);
      await expect(
        MatchRequestSvc.acceptQuote(
          id,
          ids.client,
          new Date(sent.getTime() + QUOTE_WINDOW_MS + 1000),
        ),
      ).rejects.toMatchObject({ status: 409, code: "QUOTE_EXPIRED" });
      expect(await state(id)).toBe("awaiting_quote");
    });

    it("is the Citizen's to answer; the Mayor never sees prices", async () => {
      const id = await venueRequest();
      await MatchRequestSvc.sendQuote(id, ids.foxer, { lines: lines() });
      await expect(
        MatchRequestSvc.acceptQuote(id, ids.foxer),
      ).rejects.toMatchObject({ status: 404 });
      expect((await MatchRequestSvc.get(id, ids.mayor)).quotes).toEqual([]);
    });

    it("the Citizen can still cancel the request", async () => {
      const id = await ownIdeaRequest();
      await MatchRequestSvc.sendQuote(id, ids.foxer, { lines: lines() });
      await MatchRequestSvc.cancel(id, ids.client);
      expect(await state(id)).toBe("cancelled");
    });
  });

  describe("paying an accepted quotation", () => {
    it("makes the Event, Booking and lines exactly as quoted, once; payment confirms it and approves the lines", async () => {
      const intent = vi
        .spyOn(PaymentSvc, "createPaymentIntent")
        .mockResolvedValue({
          clientSecret: "pi_quote_secret",
          paymentIntentId: "pi_quote",
        });
      try {
        const id = await venueRequest();
        const quote = await MatchRequestSvc.sendQuote(id, ids.foxer, {
          lines: lines(),
        });
        await MatchRequestSvc.acceptQuote(id, ids.client);
        expect(await state(id)).toBe("accepted");

        const first = await MatchRequestSvc.pay(id, ids.client);
        const again = await MatchRequestSvc.pay(id, ids.client);
        expect(again).toMatchObject({
          eventId: first.eventId,
          bookingId: first.bookingId,
        });
        expect(first.total).toBeCloseTo(quote.totalAmount.toNumber(), 2);
        expect(intent).toHaveBeenLastCalledWith(
          expect.objectContaining({ bookingId: first.bookingId }),
          { userId: ids.client },
        );

        const event = await prisma.event.findUniqueOrThrow({
          where: { id: first.eventId },
          include: {
            bookings: true,
            venueTransactions: true,
            serviceTransactions: true,
            assetTransactions: true,
          },
        });
        expect(event).toMatchObject({
          clientId: ids.client,
          organizerId: ids.foxer,
          templateId: null,
          eventCategory: "other",
          requestStatus: "approved",
        });
        expect(event.totalAmount.toNumber()).toBeCloseTo(
          quote.totalAmount.toNumber(),
          2,
        );
        expect(event.bookings[0].totalAmount.toNumber()).toBeCloseTo(
          quote.totalAmount.toNumber(),
          2,
        );
        const svc = event.serviceTransactions[0];
        const qsvc = quote.lines.find((l) => l.kind === "service")!;
        expect(svc).toMatchObject({
          serviceId: ids.service,
          providerId: ids.foxer,
        });
        expect(svc.agreedPrice.toNumber()).toBe(qsvc.agreedPrice.toNumber());
        expect(svc.platformFeeAmount?.toNumber()).toBe(
          qsvc.platformFeeAmount.toNumber(),
        );
        expect(event.assetTransactions[0]).toMatchObject({
          assetId: ids.gear,
          quantity: 2,
        });
        expect(event.venueTransactions[0]).toMatchObject({
          venueId: ids.venue,
          providerId: ids.mayor,
          status: "approved",
        });

        // Stripe reports the payment: one settlement confirms the booking
        // and approves every line (api#587).
        await PaymentSvc.handleStripeEvent({
          type: "payment_intent.succeeded",
          data: {
            object: {
              id: `pi_quote_${run}`,
              amount: Math.round(quote.totalAmount.toNumber() * 100),
              currency: "php",
              metadata: { bookingId: first.bookingId },
            },
          },
        } as never);
        const booking = await prisma.booking.findUniqueOrThrow({
          where: { id: first.bookingId },
          include: { serviceTransactions: true, assetTransactions: true },
        });
        expect(booking.status).toBe("confirmed");
        expect(booking.serviceTransactions[0].status).toBe("approved");
        expect(booking.assetTransactions[0].status).toBe("approved");
        expect(await state(id)).toBe("paid");
      } finally {
        intent.mockRestore();
      }
    });

    it("never books a quoted service twice for the same dates", async () => {
      const intent = vi
        .spyOn(PaymentSvc, "createPaymentIntent")
        .mockResolvedValue({ clientSecret: "s", paymentIntentId: "pi" });
      try {
        const when = nextStart();
        const quoteAndAccept = async () => {
          const id = await ownIdeaRequest(when);
          await MatchRequestSvc.sendQuote(id, ids.foxer, {
            lines: [{ kind: "service", listingId: ids.service, price: 1000 }],
          });
          await MatchRequestSvc.acceptQuote(id, ids.client);
          return id;
        };
        const first = await quoteAndAccept();
        const second = await quoteAndAccept();
        const paid = await MatchRequestSvc.pay(first, ids.client);
        await expect(
          MatchRequestSvc.pay(second, ids.client),
        ).rejects.toMatchObject({ status: 409, code: "AVAILABILITY_CONFLICT" });
        // Nothing was made for the second: it can still be paid another day.
        expect(
          (await MatchRequestSvc.get(second, ids.client)).bookingId,
        ).toBeNull();
        const eventsForDate = await prisma.event.findMany({
          where: {
            clientId: ids.client,
            organizerId: ids.foxer,
            startAt: when,
          },
          select: { id: true },
        });
        expect(eventsForDate).toEqual([{ id: paid.eventId }]);
      } finally {
        intent.mockRestore();
      }
    });

    it("an own idea is held at the Citizen's Place, with the Foxer's lines only", async () => {
      const intent = vi
        .spyOn(PaymentSvc, "createPaymentIntent")
        .mockResolvedValue({ clientSecret: "s", paymentIntentId: "pi" });
      try {
        const id = await ownIdeaRequest();
        await MatchRequestSvc.sendQuote(id, ids.foxer, {
          lines: [{ kind: "service", listingId: ids.service, price: 2500 }],
        });
        await MatchRequestSvc.acceptQuote(id, ids.client);
        const paid = await MatchRequestSvc.pay(id, ids.client);
        const event = await prisma.event.findUniqueOrThrow({
          where: { id: paid.eventId },
          include: { venueTransactions: true, serviceTransactions: true },
        });
        expect(event.placeId).toBe(ids.place);
        expect(event.venueTransactions).toHaveLength(0);
        expect(event.serviceTransactions).toHaveLength(1);
      } finally {
        intent.mockRestore();
      }
    });
  });
});
