import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/utils/prisma";
import BookingSvc from "../src/modules/booking/booking.service";
import EventTemplateSvc from "../src/modules/event-template/event-template.service";
import SupplierWithdrawalPriceSvc from "../src/modules/event-template/supplier-withdrawal-price.service";
import PaymentSvc from "../src/modules/payment/payment.service";
import EventRepo from "../src/modules/event/event.repository";
import EventConflictSvc from "../src/modules/event-transaction/event-conflict.service";

// Reward delivery is not part of what is checked here.
vi.mock("../src/modules/reward/reward.service", () => ({
  default: { grant: vi.fn(async () => ({})) },
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const at = (days: number) => {
  const startAt = new Date(Date.now() + days * DAY_MS);
  return { startAt, endAt: new Date(startAt.getTime() + 6 * 60 * 60 * 1000) };
};

/**
 * D5 (owner rules 2026-12-15, DEC-006, api#725): a Supplier leaving a
 * package releases nothing already booked, is told what they still owe, the
 * Event Foxer is told which bookings are affected, the withdrawal is
 * audited, and no new booking includes the offering they left.
 */
describe("a Supplier leaving a package (D5)", () => {
  const run = Math.random().toString(36).slice(2, 9);
  const users: Record<string, string> = {};
  let venueId = "";
  let assetId = "";
  let requiredAssetId = "";
  let templateId = "";
  const extraTemplateIds: string[] = [];
  let assetLineId = "";
  let referenceTotal = 0;
  let leftAt = new Date();
  let staleTemplate: Awaited<
    ReturnType<typeof EventTemplateSvc.getPublicTemplateWithItemOwners>
  > = null;
  let left: Awaited<ReturnType<typeof EventTemplateSvc.leaveMatch>>;
  const booked: Record<string, { bookingId: string; eventId: string }> = {};

  const mkUser = (tag: string, roleType: string[] = []) =>
    prisma.user.create({
      data: {
        email: `d5_${tag}_${run}@test.com`,
        password: "test-hash",
        name: `D5 ${tag}`,
        roleType: roleType as never,
        isEmailVerified: true,
      },
    });

  const mkTemplate = (name: string) =>
    prisma.eventTemplate.create({
      data: {
        ownerId: users.foxer,
        name: `${name} ${run}`,
        description: "Synthetic package for supplier withdrawal tests",
        category: "social",
        targetCity: "Manila",
        targetCountry: "Philippines",
        isPublic: true,
        status: "published",
      },
    });

  const book = (
    userId: string,
    days: number,
    excludedAssetIds: string[] = [],
    template = templateId,
  ) =>
    BookingSvc.bookFromTemplate({
      userId,
      templateId: template,
      guestCount: 2,
      ...at(days),
      excludedAssetIds,
    });

  beforeAll(async () => {
    users.foxer = (await mkUser("foxer", ["eventFoxer"])).id;
    users.mayor = (await mkUser("mayor", ["venueFoxer"])).id;
    users.provider = (await mkUser("provider", ["providerFoxer"])).id;
    for (const c of [
      "ref",
      "unpaid",
      "paid",
      "after",
      "race",
      "req",
      "same",
      "first",
      "second",
    ]) {
      users[c] = (await mkUser(c)).id;
    }

    venueId = (
      await prisma.venue.create({
        data: {
          mayorId: users.mayor,
          category: "indoor",
          name: `D5 venue ${run}`,
          description: "d5 fixture",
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
    const mkAsset = async (name: string) =>
      (
        await prisma.asset.create({
          data: {
            ownerId: users.provider,
            category: "equipment",
            name: `${name} ${run}`,
            description: "d5 fixture",
            quantity: 5,
            price: 500,
            billingRate: "daily",
            status: "available",
          },
        })
      ).id;
    assetId = await mkAsset("D5 speaker");
    requiredAssetId = await mkAsset("D5 lights");

    // The package: its venue (required) and the speaker (optional), both
    // agreed to by their Suppliers.
    templateId = (await mkTemplate("D5 package")).id;
    await prisma.eventTemplateVenue.create({
      data: {
        templateId,
        venueId,
        matched: true,
        matchRequestStatus: "accepted",
      },
    });
    assetLineId = (
      await prisma.eventTemplateAsset.create({
        data: {
          templateId,
          assetId,
          agreedPrice: 500,
          isOptional: true,
          matched: true,
          matchRequestStatus: "accepted",
        },
      })
    ).id;

    // The same package without the speaker, priced for comparison.
    const ref = await book(users.ref, 60, [assetLineId]);
    referenceTotal = Number(ref.booking.totalAmount);
    await prisma.booking.update({
      where: { id: ref.booking.id },
      data: { status: "cancelled" },
    });

    // Two bookings made before the Supplier leaves: one unpaid, one paid.
    for (const [who, days] of [
      ["unpaid", 61],
      ["paid", 62],
    ] as const) {
      const made = await book(users[who], days);
      booked[who] = { bookingId: made.booking.id, eventId: made.eventId };
    }
    await prisma.booking.update({
      where: { id: booked.paid.bookingId },
      data: { status: "confirmed" },
    });

    // What a booking that started before the leave would have read.
    staleTemplate =
      await EventTemplateSvc.getPublicTemplateWithItemOwners(templateId);

    leftAt = new Date();
    left = await EventTemplateSvc.leaveMatch({
      matchId: assetLineId,
      type: "asset",
      supplierId: users.provider,
      reason: "unavailable_on_date",
    });
  });

  afterAll(async () => {
    const ids = Object.values(users);
    const events = await prisma.event.findMany({
      where: { clientId: { in: ids } },
      select: { id: true },
    });
    const eventIds = events.map((e) => e.id);
    const invoices = await prisma.invoice.findMany({
      where: { payerId: { in: ids } },
      select: { id: true },
    });
    const invoiceIds = invoices.map((i) => i.id);
    await prisma.auditLog.deleteMany({
      where: { targetId: { in: [templateId, ...extraTemplateIds] } },
    });
    await prisma.payment.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoiceId: { in: invoiceIds } },
    });
    await prisma.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await prisma.eventAssetTransaction.deleteMany({
      where: { eventId: { in: eventIds } },
    });
    await prisma.eventVenueTransaction.deleteMany({
      where: { eventId: { in: eventIds } },
    });
    await prisma.booking.deleteMany({ where: { userId: { in: ids } } });
    await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
    await prisma.eventTemplateAsset.deleteMany({
      where: { templateId: { in: [templateId, ...extraTemplateIds] } },
    });
    await prisma.eventTemplateVenue.deleteMany({
      where: { templateId: { in: [templateId, ...extraTemplateIds] } },
    });
    await prisma.eventTemplate.deleteMany({
      where: { id: { in: [templateId, ...extraTemplateIds] } },
    });
    await prisma.asset.deleteMany({
      where: { id: { in: [assetId, requiredAssetId] } },
    });
    await prisma.venue.deleteMany({ where: { id: venueId } });
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });

  it("keeps the optional line's package live, for future bookings", async () => {
    expect(left.reopened).toBe(false);
    const template = await prisma.eventTemplate.findUniqueOrThrow({
      where: { id: templateId },
    });
    expect(template.status).toBe("published");
  });

  it("releases nothing already booked, unpaid or paid", async () => {
    for (const who of ["unpaid", "paid"]) {
      const lines = await prisma.eventAssetTransaction.findMany({
        where: { bookingId: booked[who].bookingId, assetId },
      });
      expect(lines, who).toHaveLength(1);
      expect(lines[0].status, who).toBe("pending");
      expect(Number(lines[0].agreedPrice), who).toBe(500);
      expect(lines[0].attentionSince, who).toBeNull();
    }
    const statuses = await prisma.booking.findMany({
      where: { id: { in: [booked.unpaid.bookingId, booked.paid.bookingId] } },
      select: { id: true, status: true },
    });
    expect(Object.fromEntries(statuses.map((b) => [b.id, b.status]))).toEqual({
      [booked.unpaid.bookingId]: "pending",
      [booked.paid.bookingId]: "confirmed",
    });
  });

  it("returns the bookings the Supplier still owes", () => {
    expect(
      left.openBookings.map((b: { bookingId: string }) => b.bookingId).sort(),
    ).toEqual([booked.unpaid.bookingId, booked.paid.bookingId].sort());
    for (const b of left.openBookings) {
      expect(b).toEqual({
        bookingId: expect.any(String),
        eventId: expect.any(String),
        startAt: expect.any(Date),
        paid: expect.any(Boolean),
      });
    }
    const paid = left.openBookings.find(
      (b: { bookingId: string }) => b.bookingId === booked.paid.bookingId,
    );
    expect(paid?.paid).toBe(true);
  });

  it("tells the Supplier what they still owe", async () => {
    const notes = await prisma.notification.findMany({
      where: { userId: users.provider, createdAt: { gte: leftAt } },
    });
    const owed = notes.find((n) => n.type === "PACKAGE_SUPPLIER_OBLIGATIONS");
    expect(owed).toBeDefined();
    expect(owed!.message).toContain("2 bookings");
    expect(owed!.metadata).toMatchObject({
      templateId,
      bookingIds: expect.arrayContaining([
        booked.unpaid.bookingId,
        booked.paid.bookingId,
      ]),
    });
    // Booking references and dates only: no Citizen's name or email.
    for (const c of ["unpaid", "paid"]) {
      expect(JSON.stringify(owed)).not.toContain(`d5_${c}_${run}`);
      expect(JSON.stringify(owed)).not.toContain(`D5 ${c}`);
    }
  });

  it("tells the Event Foxer which bookings are affected", async () => {
    const notes = await prisma.notification.findMany({
      where: { userId: users.foxer, createdAt: { gte: leftAt } },
    });
    expect(notes).toHaveLength(1);
    expect(notes[0].type).toBe("PACKAGE_ANSWER");
    expect(notes[0].message).toContain("2 bookings");
    expect(notes[0].metadata).toMatchObject({
      templateId,
      bookingIds: expect.arrayContaining([
        booked.unpaid.bookingId,
        booked.paid.bookingId,
      ]),
    });
  });

  it("asks only the unpaid Citizen to review the revised package total", async () => {
    const unpaidNotes = await prisma.notification.findMany({
      where: { userId: users.unpaid, createdAt: { gte: leftAt } },
    });
    expect(unpaidNotes).toHaveLength(1);
    expect(unpaidNotes[0]).toMatchObject({
      type: "BOOKING_PRICE_REVIEW_REQUIRED",
      metadata: { bookingId: booked.unpaid.bookingId },
    });
    expect(
      await prisma.notification.count({
        where: { userId: users.paid, createdAt: { gte: leftAt } },
      }),
    ).toBe(0);
  });

  it("records the withdrawal in the package's audit history", async () => {
    const audits = await prisma.auditLog.findMany({
      where: { targetId: templateId, action: "package.supplier.left" },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(users.provider);
    expect(audits[0].metadata).toMatchObject({
      lineId: assetLineId,
      type: "asset",
      reason: "unavailable_on_date",
      reopened: false,
      openBookings: 2,
    });
  });

  it("leaves the offering out of a new booking, and out of its price", async () => {
    const made = await book(users.after, 63);
    const lines = await prisma.eventAssetTransaction.findMany({
      where: { eventId: made.eventId },
    });
    expect(lines).toHaveLength(0);
    expect(Number(made.booking.totalAmount)).toBe(referenceTotal);
  });

  it("shows an optional withdrawal as removed from the server package price", async () => {
    const loaded =
      await EventTemplateSvc.getPublicTemplateWithItemOwners(templateId);
    expect(loaded).not.toBeNull();
    const shown = await EventTemplateSvc.withBreakdownForDisplay(loaded!);
    expect(shown.price).toBe(referenceTotal);
    expect(
      shown.breakdown.lines.some((line) => line.itemId === assetLineId),
    ).toBe(false);
  });

  it("refuses a booking that read the package before the Supplier left", async () => {
    const spy = vi
      .spyOn(EventTemplateSvc, "getPublicTemplateWithItemOwners")
      .mockResolvedValueOnce(staleTemplate);
    try {
      await expect(book(users.race, 64)).rejects.toMatchObject({
        status: 409,
        code: "PACKAGE_SUPPLIER_LEFT",
      });
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.booking.count({ where: { userId: users.race } })).toBe(
      0,
    );
    expect(await prisma.event.count({ where: { clientId: users.race } })).toBe(
      0,
    );
  });

  it("blocks old payment amounts and exposes the revised server quote", async () => {
    const review = await SupplierWithdrawalPriceSvc.get(
      users.unpaid,
      booked.unpaid.bookingId,
    );
    expect(review).toMatchObject({
      status: "pending",
      previousTotal: expect.any(Number),
      revisedTotal: referenceTotal,
      lineIds: { assets: expect.any(Array) },
    });
    await expect(
      PaymentSvc.getRemainingBalance(booked.unpaid.bookingId, {
        userId: users.unpaid,
      }),
    ).resolves.toMatchObject({
      payable: false,
    });
    await expect(
      PaymentSvc.createPaymentIntent(
        { bookingId: booked.unpaid.bookingId },
        { userId: users.unpaid },
      ),
    ).rejects.toMatchObject({ code: "PRICE_REVIEW_REQUIRED" });
    await expect(
      EventConflictSvc.replacementForBooking(
        users.unpaid,
        booked.unpaid.bookingId,
      ),
    ).resolves.toMatchObject({ unpaid: false });
    expect(
      await SupplierWithdrawalPriceSvc.get(users.paid, booked.paid.bookingId),
    ).toBeNull();
  });

  it("applies the revised price only after the Citizen accepts it", async () => {
    const accepted = await SupplierWithdrawalPriceSvc.accept(
      users.unpaid,
      booked.unpaid.bookingId,
    );
    expect(accepted).toMatchObject({
      previousTotal: expect.any(Number),
      totalAmount: referenceTotal,
      currency: "PHP",
    });
    const booking = await prisma.booking.findUniqueOrThrow({
      where: { id: booked.unpaid.bookingId },
    });
    expect(Number(booking.totalAmount)).toBe(referenceTotal);
    expect(booking.supplierWithdrawalPriceReview).toBeNull();
    const replacement = await EventConflictSvc.replacementForBooking(
      users.unpaid,
      booked.unpaid.bookingId,
    );
    expect(replacement.unpaid).toBe(true);
    expect(Number(replacement.totalAmount)).toBe(referenceTotal);
    const departed = await prisma.eventAssetTransaction.findFirstOrThrow({
      where: { bookingId: booked.unpaid.bookingId, assetId },
    });
    expect(departed.included).toBe(false);
    expect(
      Number(
        (
          await prisma.booking.findUniqueOrThrow({
            where: { id: booked.paid.bookingId },
          })
        ).totalAmount,
      ),
    ).toBeGreaterThan(referenceTotal);
  });

  it("refuses a new booking when a required Supplier has left", async () => {
    const requiredTemplateId = (await mkTemplate("D5 required")).id;
    extraTemplateIds.push(requiredTemplateId);
    await prisma.eventTemplateVenue.create({
      data: {
        templateId: requiredTemplateId,
        venueId,
        matched: true,
        matchRequestStatus: "accepted",
      },
    });
    // Left, but the package not yet taken down: the moment between
    // leaveMatch's two writes.
    await prisma.eventTemplateAsset.create({
      data: {
        templateId: requiredTemplateId,
        assetId: requiredAssetId,
        agreedPrice: 300,
        isOptional: false,
        matched: true,
        matchRequestStatus: "declined",
        supplierWithdrawnAt: new Date(),
      },
    });
    await expect(
      book(users.req, 65, [], requiredTemplateId),
    ).rejects.toMatchObject({ status: 409, code: "PACKAGE_SUPPLIER_LEFT" });
    expect(await prisma.booking.count({ where: { userId: users.req } })).toBe(
      0,
    );
  });

  it("treats a departed venue as required even on an old row marked optional", async () => {
    const legacyTemplateId = (await mkTemplate("D5 legacy venue")).id;
    extraTemplateIds.push(legacyTemplateId);
    await prisma.eventTemplateVenue.create({
      data: {
        templateId: legacyTemplateId,
        venueId,
        isOptional: true,
        matched: true,
        matchRequestStatus: "declined",
        supplierWithdrawnAt: new Date(),
      },
    });
    await expect(
      book(users.req, 66, [], legacyTemplateId),
    ).rejects.toMatchObject({ status: 409, code: "PACKAGE_SUPPLIER_LEFT" });
  });

  it.each(["declined", "expired"] as const)(
    "keeps an ordinary %s required invitation retryable instead of treating it as a withdrawal",
    async (status) => {
      const retryTemplateId = (await mkTemplate(`D5 retry ${status}`)).id;
      extraTemplateIds.push(retryTemplateId);
      await prisma.eventTemplateVenue.create({
        data: {
          templateId: retryTemplateId,
          venueId,
          matched: true,
          matchRequestStatus: "accepted",
        },
      });
      await prisma.eventTemplateAsset.create({
        data: {
          templateId: retryTemplateId,
          assetId: requiredAssetId,
          isOptional: false,
          matched: false,
          matchRequestStatus: status,
          supplierWithdrawnAt: null,
        },
      });
      const made = await book(
        users.req,
        status === "declined" ? 67 : 68,
        [],
        retryTemplateId,
      );
      expect(made.booking.status).toBe("pending");
    },
  );

  it("never books a Supplier who leaves at the same moment without counting it", async () => {
    // A booking and a withdrawal racing: either the booking holds the line
    // first (then it is among what the Supplier still owes) or the Supplier
    // left first (then the booking is refused, or made without them).
    const raceTemplateId = (await mkTemplate("D5 race")).id;
    extraTemplateIds.push(raceTemplateId);
    await prisma.eventTemplateVenue.create({
      data: {
        templateId: raceTemplateId,
        venueId,
        matched: true,
        matchRequestStatus: "accepted",
      },
    });
    const lineId = (
      await prisma.eventTemplateAsset.create({
        data: {
          templateId: raceTemplateId,
          assetId: requiredAssetId,
          agreedPrice: 300,
          isOptional: true,
          matched: true,
          matchRequestStatus: "accepted",
        },
      })
    ).id;
    // Warm the package read, as a Citizen's page would have.
    await EventTemplateSvc.getPublicTemplateWithItemOwners(raceTemplateId);

    const [booking, leaving] = await Promise.allSettled([
      book(users.same, 66, [], raceTemplateId),
      EventTemplateSvc.leaveMatch({
        matchId: lineId,
        type: "asset",
        supplierId: users.provider,
        reason: "other",
        note: "race",
      }),
    ]);
    expect(leaving.status).toBe("fulfilled");
    const owed =
      leaving.status === "fulfilled"
        ? leaving.value.openBookings.map((b) => b.bookingId)
        : [];
    if (booking.status === "rejected") {
      expect(booking.reason).toMatchObject({
        status: 409,
        code: "PACKAGE_SUPPLIER_LEFT",
      });
      return;
    }
    const lines = await prisma.eventAssetTransaction.findMany({
      where: { eventId: booking.value.eventId, assetId: requiredAssetId },
    });
    if (lines.length > 0) {
      expect(owed).toContain(booking.value.booking.id);
    } else {
      expect(owed).not.toContain(booking.value.booking.id);
    }
  });

  // The two orders of that race, each forced (api#875).
  const mkRacePackage = async (name: string) => {
    const id = (await mkTemplate(name)).id;
    extraTemplateIds.push(id);
    await prisma.eventTemplateVenue.create({
      data: {
        templateId: id,
        venueId,
        matched: true,
        matchRequestStatus: "accepted",
      },
    });
    const line = await prisma.eventTemplateAsset.create({
      data: {
        templateId: id,
        assetId: requiredAssetId,
        agreedPrice: 300,
        isOptional: true,
        matched: true,
        matchRequestStatus: "accepted",
      },
    });
    await EventTemplateSvc.getPublicTemplateWithItemOwners(id);
    return { id, lineId: line.id };
  };

  /** Until `work` is done, or is waiting for a row someone else holds. */
  const doneOrWaiting = async (work: Promise<unknown>) => {
    let done = false;
    void work.then(
      () => (done = true),
      () => (done = true),
    );
    for (let i = 0; i < 80; i++) {
      if (done) return "done";
      const [{ waiting }] = await prisma.$queryRaw<{ waiting: number }[]>`
        SELECT COUNT(*)::int AS waiting FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (waiting > 0) return "waiting";
      await new Promise((r) => setTimeout(r, 25));
    }
    return "neither";
  };

  it("counts a booking being made when its Supplier leaves", async () => {
    const pack = await mkRacePackage("D5 booking first");
    const create = EventRepo.createFromTemplate.bind(EventRepo);
    let leaving: ReturnType<typeof EventTemplateSvc.leaveMatch> | undefined;
    let state = "";
    // The Supplier leaves once the booking has checked its lines and before
    // it is saved.
    const spy = vi
      .spyOn(EventRepo, "createFromTemplate")
      .mockImplementationOnce(async (...args) => {
        leaving = EventTemplateSvc.leaveMatch({
          matchId: pack.lineId,
          type: "asset",
          supplierId: users.provider,
          reason: "other",
          note: "booking first",
        });
        state = await doneOrWaiting(leaving);
        return create(...args);
      });
    try {
      const made = await book(users.first, 70, [], pack.id);
      expect(state).toBe("waiting");
      const owed = (await leaving!).openBookings.map((b) => b.bookingId);
      expect(owed).toEqual([made.booking.id]);
    } finally {
      spy.mockRestore();
    }
  });

  it("waits for a Supplier who is leaving, then doesn't book them", async () => {
    const pack = await mkRacePackage("D5 leaving first");
    let booking: ReturnType<typeof book> | undefined;
    let state = "";
    await prisma.$transaction(async (tx) => {
      await tx.eventTemplateAsset.update({
        where: { id: pack.lineId },
        data: {
          matchRequestStatus: "declined",
          supplierWithdrawnAt: new Date(),
        },
      });
      booking = book(users.second, 74, [], pack.id);
      state = await doneOrWaiting(booking);
    });
    await expect(booking).rejects.toMatchObject({
      status: 409,
      code: "PACKAGE_SUPPLIER_LEFT",
    });
    expect(state).toBe("waiting");
  });
});
