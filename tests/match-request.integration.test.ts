import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { RoleType } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import MatchRequestSvc, {
  MAYOR_WINDOW_MS,
} from "../src/modules/match-request/match-request.service";
import PaymentSvc from "../src/modules/payment/payment.service";
import PayoutSvc from "../src/modules/payout/payout.service";
import request from "supertest";
import app from "../src/app";
import { signTestSession } from "./helpers/test-session";

/** Match requests: agreed first, paid last (api#525). */
describe("a match request", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const startAt = new Date(Date.now() + 30 * DAY);
  const ids = {
    client: "",
    foxer: "",
    mayor: "",
    other: "",
    venue: "",
    ownVenue: "",
    partnerVenue: "",
    place: "",
    otherPlace: "",
    pkg: "",
    draftPkg: "",
    otherPkg: "",
    service: "",
    svcPkg: "",
  };

  // Only a Citizen sends and only an Event Foxer receives (api#608).
  const makeUser = async (name: string, roleType: RoleType[] = []) =>
    (
      await prisma.user.create({
        data: {
          email: `mr-${name}-${run}@test.com`,
          username: `mr_${name}_${run}`,
          password: "pw",
          name,
          isEmailVerified: true,
          roleType,
        },
      })
    ).id;

  const makeVenue = async (mayorId: string, name: string) =>
    (
      await prisma.venue.create({
        data: {
          mayorId,
          category: "indoor",
          name: `${name} ${run}`,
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

  const makePlace = async (creatorId: string) =>
    (
      await prisma.place.create({
        data: {
          creatorId,
          name: `Garden ${run}`,
          city: "Quezon City",
          addressLine: "2 Private Road",
          lat: 14.6,
          lng: 121,
        },
      })
    ).id;

  const makePackage = async (
    ownerId: string,
    venueId: string,
    status: "published" | "draft" = "published",
    serviceId?: string,
  ) =>
    (
      await prisma.eventTemplate.create({
        data: {
          ownerId,
          name: `Garden party ${run}`,
          description: "desc",
          category: "social",
          status,
          isPublic: true,
          templateVenues: { create: [{ venueId }] },
          ...(serviceId
            ? { templateServices: { create: [{ serviceId }] } }
            : {}),
        },
      })
    ).id;

  const submit = (over: object = {}) =>
    MatchRequestSvc.submit(ids.client, {
      foxerId: ids.foxer,
      kind: "package",
      templateId: ids.pkg,
      startAt,
      guestCount: 10,
      ...over,
    });

  const history = async (id: string) =>
    (await MatchRequestSvc.get(id, ids.client)).history.map((h) => h.toState);

  beforeAll(async () => {
    ids.client = await makeUser("client");
    ids.foxer = await makeUser("foxer", [RoleType.eventFoxer]);
    ids.mayor = await makeUser("mayor");
    ids.other = await makeUser("other");
    ids.venue = await makeVenue(ids.mayor, "Mayor Hall");
    ids.ownVenue = await makeVenue(ids.foxer, "Foxer Hall");
    ids.partnerVenue = await makeVenue(ids.mayor, "Partner Hall");
    await prisma.venueEventFoxerAffiliation.create({
      data: {
        venueId: ids.partnerVenue,
        eventFoxerId: ids.foxer,
        initiatedBy: "eventFoxer",
        status: "approved",
      },
    });
    ids.place = await makePlace(ids.client);
    ids.otherPlace = await makePlace(ids.other);
    ids.pkg = await makePackage(ids.foxer, ids.venue);
    ids.draftPkg = await makePackage(ids.foxer, ids.venue, "draft");
    ids.otherPkg = await makePackage(ids.other, ids.venue);
    // A package with a Supplier's service too, for what payment approves.
    ids.service = (
      await prisma.service.create({
        data: {
          ownerId: ids.other,
          category: "catering",
          name: `Catering ${run}`,
          description: "desc",
          price: 500,
          billingRate: "daily",
          status: "available",
        },
      })
    ).id;
    ids.svcPkg = await makePackage(
      ids.foxer,
      ids.venue,
      "published",
      ids.service,
    );
  });

  afterAll(async () => {
    const users = [ids.client, ids.foxer, ids.mayor, ids.other];
    await prisma.matchRequest.deleteMany({ where: { clientId: ids.client } });
    await prisma.passportStamp.deleteMany({
      where: { booking: { userId: ids.client } },
    });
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
    await prisma.payout.deleteMany({ where: { providerId: { in: users } } });
    await prisma.payment.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await prisma.notification.deleteMany({ where: { userId: { in: users } } });
    await prisma.eventVenueTransaction.deleteMany({
      where: { event: { clientId: ids.client } },
    });
    await prisma.eventServiceTransaction.deleteMany({
      where: { event: { clientId: ids.client } },
    });
    await prisma.eventAssetTransaction.deleteMany({
      where: { event: { clientId: ids.client } },
    });
    await prisma.booking.deleteMany({ where: { userId: ids.client } });
    await prisma.event.deleteMany({ where: { clientId: ids.client } });
    await prisma.eventTemplate.deleteMany({
      where: { ownerId: { in: users } },
    });
    await prisma.service.deleteMany({ where: { ownerId: { in: users } } });
    await prisma.venueEventFoxerAffiliation.deleteMany({
      where: { eventFoxerId: ids.foxer },
    });
    await prisma.place.deleteMany({ where: { creatorId: { in: users } } });
    await prisma.venue.deleteMany({ where: { mayorId: { in: users } } });
    await prisma.passport.deleteMany({ where: { userId: { in: users } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  describe("needs a location and the package by id", () => {
    it("takes a package by id, never another package", async () => {
      await expect(submit({ templateId: undefined })).rejects.toMatchObject({
        status: 400,
      });
      await expect(submit({ templateId: ids.otherPkg })).rejects.toMatchObject({
        status: 404,
      });
      await expect(submit({ templateId: ids.draftPkg })).rejects.toMatchObject({
        status: 409,
        code: "NOT_BOOKABLE",
      });
    });

    it("refuses a request with no venue or place", async () => {
      await expect(
        submit({ kind: "venue", templateId: undefined }),
      ).rejects.toMatchObject({ status: 409, code: "VENUE_REQUIRED" });
      await expect(
        submit({ kind: "own_idea", templateId: undefined }),
      ).rejects.toMatchObject({ status: 409, code: "VENUE_REQUIRED" });
    });

    it("holds an own idea only at the Citizen's own place", async () => {
      await expect(
        submit({
          kind: "own_idea",
          templateId: undefined,
          placeId: ids.otherPlace,
        }),
      ).rejects.toMatchObject({ status: 404 });
      const r = await submit({
        kind: "own_idea",
        templateId: undefined,
        placeId: ids.place,
      });
      expect(r).toMatchObject({
        state: "awaiting_foxer",
        placeId: ids.place,
        venueId: null,
        mayorId: null,
      });
    });

    it("refuses a date in the past and a request to oneself", async () => {
      await expect(
        submit({ startAt: new Date(Date.now() - DAY) }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(submit({ foxerId: ids.client })).rejects.toMatchObject({
        status: 400,
      });
    });
  });

  // api#608: a match request is a Citizen asking an Event Foxer, checked on
  // the stored accounts, never on what the request says.
  describe("only a Citizen sends and only an Event Foxer receives", () => {
    const sendAs = (senderId: string, foxerId = ids.foxer) =>
      MatchRequestSvc.submit(senderId, {
        foxerId,
        kind: "package",
        templateId: ids.pkg,
        startAt,
        guestCount: 10,
      });

    it("refuses a recipient who isn't an Event Foxer (403)", async () => {
      await expect(submit({ foxerId: ids.other })).rejects.toMatchObject({
        status: 403,
      });
    });

    it.each([
      ["a Provider", [RoleType.providerFoxer]],
      ["an Investor", [RoleType.providerFoxer, RoleType.investor]],
      ["a Venue Foxer", [RoleType.venueFoxer]],
      ["an Event Foxer", [RoleType.eventFoxer]],
    ])(
      "refuses %s as the sender (403), and stores nothing",
      async (label, roles) => {
        const sender = await makeUser(
          `sender-${label.replace(/\W/g, "")}`,
          roles as RoleType[],
        );
        await expect(sendAs(sender)).rejects.toMatchObject({ status: 403 });
        expect(
          await prisma.matchRequest.count({ where: { clientId: sender } }),
        ).toBe(0);
      },
    );

    it("refuses an admin as the sender (403)", async () => {
      const admin = await makeUser("sender-admin");
      await prisma.user.update({
        where: { id: admin },
        data: { systemRole: "admin" },
      });
      await expect(sendAs(admin)).rejects.toMatchObject({ status: 403 });
    });
  });

  describe("asks the venue's Mayor first", () => {
    it("when the Mayor isn't the Foxer or a partner, for 72 hours", async () => {
      const before = Date.now();
      const r = await submit();
      expect(r).toMatchObject({
        state: "awaiting_mayor",
        mayorId: ids.mayor,
        venueId: ids.venue,
        templateId: ids.pkg,
      });
      const left = r.mayorDeadline!.getTime() - before;
      expect(left).toBeGreaterThanOrEqual(MAYOR_WINDOW_MS - 5_000);
      expect(left).toBeLessThanOrEqual(MAYOR_WINDOW_MS + 5_000);
      const told = await prisma.notification.findFirst({
        where: {
          userId: ids.mayor,
          metadata: { path: ["matchRequestId"], equals: r.id },
        },
      });
      expect(told).not.toBeNull();
    });

    it("not when the Foxer is the venue's Mayor or its partner", async () => {
      const own = await submit({
        kind: "venue",
        templateId: undefined,
        venueId: ids.ownVenue,
      });
      expect(own).toMatchObject({ state: "awaiting_foxer", mayorId: null });
      const partner = await submit({
        kind: "venue",
        templateId: undefined,
        venueId: ids.partnerVenue,
      });
      expect(partner).toMatchObject({ state: "awaiting_foxer", mayorId: null });
    });
  });

  describe("moves through its answers", () => {
    it("Mayor, then Foxer: a package request is then payable", async () => {
      const r = await submit();
      await expect(
        MatchRequestSvc.mayorRespond(r.id, ids.other, true),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        MatchRequestSvc.foxerRespond(r.id, ids.foxer, true),
      ).rejects.toMatchObject({ status: 409 });

      await MatchRequestSvc.mayorRespond(r.id, ids.mayor, true);
      await expect(
        MatchRequestSvc.mayorRespond(r.id, ids.mayor, true),
      ).rejects.toMatchObject({ status: 409, code: "REQUEST_CHANGED" });
      const accepted = await MatchRequestSvc.foxerRespond(
        r.id,
        ids.foxer,
        true,
      );
      expect(accepted.state).toBe("accepted");
      expect(await history(r.id)).toEqual([
        "awaiting_mayor",
        "awaiting_foxer",
        "accepted",
      ]);
      // Acceptance isn't a booking: nothing is made until the Citizen pays.
      const row = await prisma.matchRequest.findUnique({ where: { id: r.id } });
      expect(row).toMatchObject({ eventId: null, bookingId: null });
    });

    it("a request without a package waits for a quotation", async () => {
      const r = await submit({
        kind: "venue",
        templateId: undefined,
        venueId: ids.ownVenue,
      });
      const accepted = await MatchRequestSvc.foxerRespond(
        r.id,
        ids.foxer,
        true,
      );
      expect(accepted.state).toBe("awaiting_quote");
      await expect(MatchRequestSvc.pay(r.id, ids.client)).rejects.toMatchObject(
        { status: 409, code: "NOT_ACCEPTED" },
      );
    });

    it("a decline ends it with its reason", async () => {
      const r = await submit();
      const declined = await MatchRequestSvc.mayorRespond(
        r.id,
        ids.mayor,
        false,
        "Closed for repairs",
      );
      expect(declined).toMatchObject({
        state: "declined",
        declineReason: "Closed for repairs",
      });
      await expect(
        MatchRequestSvc.cancel(r.id, ids.client),
      ).rejects.toMatchObject({ status: 409 });
    });

    it("the Citizen can withdraw it before paying", async () => {
      const r = await submit();
      const cancelled = await MatchRequestSvc.cancel(r.id, ids.client);
      expect(cancelled.state).toBe("cancelled");
      await expect(
        MatchRequestSvc.mayorRespond(r.id, ids.mayor, true),
      ).rejects.toMatchObject({ status: 409 });
    });

    it("only its parties can read it", async () => {
      const r = await submit();
      await expect(MatchRequestSvc.get(r.id, ids.other)).rejects.toMatchObject({
        status: 404,
      });
      expect((await MatchRequestSvc.get(r.id, ids.mayor)).id).toBe(r.id);
      expect(
        (await MatchRequestSvc.listInbox(ids.mayor)).some((x) => x.id === r.id),
      ).toBe(true);
    });
  });

  describe("the Mayor's 72 hours", () => {
    it("reminds once with a day left, then expires and tells the Citizen", async () => {
      const r = await submit();
      const deadline = r.mayorDeadline!.getTime();

      const early = await MatchRequestSvc.sweep(new Date(deadline - 2 * DAY));
      expect(early.reminded).toBe(0);
      await MatchRequestSvc.sweep(new Date(deadline - 12 * HOUR));
      await MatchRequestSvc.sweep(new Date(deadline - 11 * HOUR));
      const reminders = await prisma.notification.count({
        where: {
          userId: ids.mayor,
          title: "A match request is waiting for you",
          metadata: { path: ["matchRequestId"], equals: r.id },
        },
      });
      expect(reminders).toBe(1);

      await MatchRequestSvc.sweep(new Date(deadline + HOUR));
      expect((await MatchRequestSvc.get(r.id, ids.client)).state).toBe(
        "expired",
      );
      const told = await prisma.notification.findFirst({
        where: {
          userId: ids.client,
          title: "Match request expired",
          metadata: { path: ["matchRequestId"], equals: r.id },
        },
      });
      expect(told).not.toBeNull();
      expect((await history(r.id)).at(-1)).toBe("expired");
    });

    it("an answer after the deadline expires it instead", async () => {
      const r = await submit();
      await expect(
        MatchRequestSvc.mayorRespond(
          r.id,
          ids.mayor,
          true,
          undefined,
          new Date(r.mayorDeadline!.getTime() + 1),
        ),
      ).rejects.toMatchObject({ status: 409, code: "REQUEST_EXPIRED" });
      expect((await MatchRequestSvc.get(r.id, ids.client)).state).toBe(
        "expired",
      );
    });
  });

  describe("a package whose price can't cover its Suppliers (api#858)", () => {
    const setRate = (billingRate: "hourly" | "daily") =>
      prisma.service.update({
        where: { id: ids.service },
        data: { billingRate },
      });
    afterEach(() => setRate("daily"));
    const endAt = new Date(startAt.getTime() + 10 * HOUR);

    it("isn't accepted until it is repriced, and says both amounts", async () => {
      await setRate("hourly");
      const r = await submit({ templateId: ids.svcPkg, endAt });
      await MatchRequestSvc.mayorRespond(r.id, ids.mayor, true);
      await expect(
        MatchRequestSvc.foxerRespond(r.id, ids.foxer, true),
      ).rejects.toMatchObject({
        status: 409,
        code: "PACKAGE_REPRICE_REQUIRED",
        message: expect.stringMatching(/Sell it per event .*, then accept/),
      });
      expect((await MatchRequestSvc.get(r.id, ids.client)).state).toBe(
        "awaiting_foxer",
      );
      await setRate("daily");
      expect(
        (await MatchRequestSvc.foxerRespond(r.id, ids.foxer, true)).state,
      ).toBe("accepted");
    });

    it("isn't booked if it stops covering them before payment", async () => {
      const r = await submit({ templateId: ids.svcPkg, endAt });
      await MatchRequestSvc.mayorRespond(r.id, ids.mayor, true);
      await MatchRequestSvc.foxerRespond(r.id, ids.foxer, true);
      await setRate("hourly");
      await expect(MatchRequestSvc.pay(r.id, ids.client)).rejects.toMatchObject(
        {
          status: 409,
          code: "PACKAGE_REPRICE_REQUIRED",
          message: expect.not.stringMatching(/PHP/),
        },
      );
      expect(
        await prisma.event.count({
          where: { clientId: ids.client, templateId: ids.svcPkg },
        }),
      ).toBe(0);
      expect(
        await prisma.notification.count({
          where: { userId: ids.foxer, type: "PACKAGE_REPRICE_REQUIRED" },
        }),
      ).toBe(1);
    });

    describe("the price agreed with the Citizen (api#973)", () => {
      const setPrice = (price: number) =>
        prisma.service.update({ where: { id: ids.service }, data: { price } });
      const agreedTotalOf = async (id: string) => {
        const row = await prisma.matchRequest.findUniqueOrThrow({
          where: { id },
          select: { agreedTotal: true },
        });
        return row.agreedTotal === null ? null : Number(row.agreedTotal);
      };
      afterEach(() => setPrice(500));

      it("is saved when the Foxer accepts a request that could not be priced when it was asked", async () => {
        const intent = vi
          .spyOn(PaymentSvc, "createPaymentIntent")
          .mockResolvedValue({ clientSecret: "s", paymentIntentId: "pi_73" });
        try {
          await setRate("hourly");
          const r = await submit({ templateId: ids.svcPkg, endAt });
          expect(await agreedTotalOf(r.id)).toBeNull();
          await MatchRequestSvc.mayorRespond(r.id, ids.mayor, true);
          await setRate("daily");
          await MatchRequestSvc.foxerRespond(r.id, ids.foxer, true);
          const agreed = await agreedTotalOf(r.id);
          expect(agreed).toBeGreaterThan(0);

          // A rise before they pay is refused, with nothing charged.
          await setPrice(900);
          await expect(
            MatchRequestSvc.pay(r.id, ids.client),
          ).rejects.toMatchObject({
            status: 409,
            code: "PRICE_CHANGED",
            message: expect.stringMatching(/Nothing was charged/),
          });
          expect(intent).not.toHaveBeenCalled();
          expect(await agreedTotalOf(r.id)).toBeGreaterThan(agreed!);
        } finally {
          intent.mockRestore();
        }
      });

      it("is left as it was asked when the request already had one", async () => {
        const r = await submit({ templateId: ids.svcPkg, endAt });
        const asked = await agreedTotalOf(r.id);
        expect(asked).toBeGreaterThan(0);
        await MatchRequestSvc.mayorRespond(r.id, ids.mayor, true);
        await setPrice(900);
        await MatchRequestSvc.foxerRespond(r.id, ids.foxer, true);
        expect(await agreedTotalOf(r.id)).toBe(asked);
      });
    });
  });

  it("never charges more than was asked for without saying so first (api#858)", async () => {
    const intent = vi
      .spyOn(PaymentSvc, "createPaymentIntent")
      .mockResolvedValue({ clientSecret: "s", paymentIntentId: "pi_up" });
    const setPrice = (price: number) =>
      prisma.service.update({ where: { id: ids.service }, data: { price } });
    try {
      const start = new Date(startAt.getTime() + 20 * DAY);
      const r = await submit({ templateId: ids.svcPkg, startAt: start });
      await MatchRequestSvc.mayorRespond(r.id, ids.mayor, true);
      await setPrice(900);
      await MatchRequestSvc.foxerRespond(r.id, ids.foxer, true);
      await expect(MatchRequestSvc.pay(r.id, ids.client)).rejects.toMatchObject(
        {
          status: 409,
          code: "PRICE_CHANGED",
          message: expect.stringMatching(/Nothing was charged/),
        },
      );
      expect(intent).not.toHaveBeenCalled();
      // Told the new price, they pay again: that is their yes to it.
      const paid = await MatchRequestSvc.pay(r.id, ids.client);
      const booking = await prisma.booking.findUniqueOrThrow({
        where: { id: paid.bookingId },
      });
      expect(Number(booking.totalAmount)).toBe(paid.total);
      expect(paid.total).toBeGreaterThan(1900);
    } finally {
      await setPrice(500);
      intent.mockRestore();
    }
  });

  describe("paying", () => {
    it("books it once, and the payment and check-in give a stamp at the venue", async () => {
      const intent = vi
        .spyOn(PaymentSvc, "createPaymentIntent")
        .mockResolvedValue({
          clientSecret: "pi_test_secret",
          paymentIntentId: "pi_test",
        });
      // Check-in starts the payout, which would ask the real Stripe.
      const charge = vi
        .spyOn(PayoutSvc, "resolveChargeId")
        .mockResolvedValue(null);
      try {
        const r = await submit({ templateId: ids.svcPkg });
        await expect(
          MatchRequestSvc.pay(r.id, ids.client),
        ).rejects.toMatchObject({ status: 409, code: "NOT_ACCEPTED" });
        await MatchRequestSvc.mayorRespond(r.id, ids.mayor, true);
        await MatchRequestSvc.foxerRespond(r.id, ids.foxer, true);
        await expect(
          MatchRequestSvc.pay(r.id, ids.other),
        ).rejects.toMatchObject({ status: 404 });

        const first = await MatchRequestSvc.pay(r.id, ids.client);
        const again = await MatchRequestSvc.pay(r.id, ids.client);
        expect(again).toMatchObject({
          eventId: first.eventId,
          bookingId: first.bookingId,
        });
        expect(first.clientSecret).toBe("pi_test_secret");
        expect(intent).toHaveBeenLastCalledWith(
          expect.objectContaining({ bookingId: first.bookingId }),
          { userId: ids.client },
        );

        const event = await prisma.event.findUnique({
          where: { id: first.eventId },
          include: {
            bookings: true,
            venueTransactions: true,
            serviceTransactions: true,
          },
        });
        expect(event).toMatchObject({
          clientId: ids.client,
          requestStatus: "approved",
        });
        expect(event!.bookings).toHaveLength(1);
        expect(event!.bookings[0].status).toBe("pending");
        // The venue agreed to this request, so its line is confirmed.
        expect(event!.venueTransactions).toHaveLength(1);
        expect(event!.venueTransactions[0]).toMatchObject({
          venueId: ids.venue,
          status: "approved",
        });

        // The pending payment POST /bookings makes, made once.
        const payments = await prisma.payment.findMany({
          where: {
            invoice: { items: { some: { sourceId: first.bookingId } } },
          },
        });
        expect(payments.map((p) => p.status)).toEqual(["pending"]);

        // New bookings get no ticket code (api#632); give this one an old
        // code, which still checks in, but not while the booking is unpaid.
        expect(event!.bookings[0].ticketCode).toBeNull();
        const ticketCode = `BKG-OLD${run.toUpperCase()}`;
        await prisma.booking.update({
          where: { id: first.bookingId },
          data: { ticketCode },
        });
        const scan = (userId: string, roles: RoleType[] = []) =>
          request(app)
            .patch("/api/v1/bookings/check-in")
            .set(
              "Authorization",
              `Bearer ${signTestSession({
                userId,
                email: `${userId}@test.com`,
                systemRole: "user",
                roleType: roles,
              })}`,
            )
            .send({ ticketCode });
        const unpaidScan = await scan(ids.foxer, [RoleType.eventFoxer]);
        expect(unpaidScan.status).toBe(409);

        // Stripe reports the payment: the booking is confirmed.
        await PaymentSvc.handleStripeEvent({
          type: "payment_intent.succeeded",
          data: {
            object: {
              id: `pi_test_${run}`,
              status: "succeeded",
              amount: Math.round(first.total * 100),
              currency: "php",
              metadata: { bookingId: first.bookingId },
            },
          },
        } as never);
        const paid = await prisma.booking.findUnique({
          where: { id: first.bookingId },
        });
        expect(paid!.status).toBe("confirmed");
        // Settling the pending payment approves every line, so every
        // Supplier is paid out, as for any booking.
        const lines = await prisma.event.findUnique({
          where: { id: first.eventId },
          select: { venueTransactions: true, serviceTransactions: true },
        });
        expect(event!.serviceTransactions).toHaveLength(1);
        expect(
          [...lines!.venueTransactions, ...lines!.serviceTransactions].map(
            (l) => l.status,
          ),
        ).toEqual(["approved", "approved"]);
        expect((await MatchRequestSvc.get(r.id, ids.client)).state).toBe(
          "paid",
        );
        await expect(
          MatchRequestSvc.pay(r.id, ids.client),
        ).rejects.toMatchObject({ status: 409, code: "ALREADY_PAID" });
        await MatchRequestSvc.sweep();
        const row = await prisma.matchRequest.findUnique({
          where: { id: r.id },
        });
        expect(row!.state).toBe("paid");
        await expect(
          MatchRequestSvc.cancel(r.id, ids.client),
        ).rejects.toMatchObject({ status: 409 });

        // The same code after paying: someone who isn't the host can't scan
        // it; the Foxer scans it at the door, through the real endpoint.
        expect((await scan(ids.other)).status).toBe(403);
        // The door only opens around the event (api#597): move it to now.
        await prisma.booking.update({
          where: { id: first.bookingId },
          data: {
            startAt: new Date(Date.now() - HOUR),
            endAt: new Date(Date.now() + HOUR),
          },
        });
        const doorScan = await scan(ids.foxer, [RoleType.eventFoxer]);
        expect(doorScan.status).toBe(200);
        expect(doorScan.body.payoutTriggered).toBe(true);
        const attended = await prisma.booking.findUnique({
          where: { id: first.bookingId },
        });
        expect(attended).toMatchObject({
          status: "completed",
          checkedIn: true,
          ticketCode,
        });
        // A stamp at the venue.
        const stamp = await prisma.passportStamp.findFirst({
          where: { bookingId: first.bookingId, forGuest: false },
        });
        expect(stamp).toMatchObject({
          eventId: first.eventId,
          venueId: ids.venue,
          locationType: "venue",
          locationName: `Mayor Hall ${run}`,
          locationCity: "Manila",
        });
      } finally {
        intent.mockRestore();
        charge.mockRestore();
      }
    });

    it("ends when the payment isn't finished in time", async () => {
      const intent = vi
        .spyOn(PaymentSvc, "createPaymentIntent")
        .mockResolvedValue({
          clientSecret: "pi_test_secret",
          paymentIntentId: "pi_test",
        });
      try {
        const r = await submit({
          startAt: new Date(startAt.getTime() + 5 * DAY),
        });
        await MatchRequestSvc.mayorRespond(r.id, ids.mayor, true);
        await MatchRequestSvc.foxerRespond(r.id, ids.foxer, true);
        const { bookingId } = await MatchRequestSvc.pay(r.id, ids.client);
        // Left unpaid past the pending-payment TTL: the payment expires, the booking is
        // cancelled (PaymentSvc), then the request ends.
        await prisma.payment.updateMany({
          where: { invoice: { items: { some: { sourceId: bookingId } } } },
          data: { createdAt: new Date(Date.now() - 2 * HOUR) },
        });
        await PaymentSvc.sweepExpiredPayments();
        const booking = await prisma.booking.findUnique({
          where: { id: bookingId },
        });
        expect(booking!.status).toBe("cancelled");
        const result = await MatchRequestSvc.sweep();
        expect(result.unpaid).toBeGreaterThanOrEqual(1);
        expect((await MatchRequestSvc.get(r.id, ids.client)).state).toBe(
          "cancelled",
        );
        await expect(
          MatchRequestSvc.pay(r.id, ids.client),
        ).rejects.toMatchObject({ status: 409 });
      } finally {
        intent.mockRestore();
      }
    });
  });
});
