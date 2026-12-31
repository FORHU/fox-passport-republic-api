import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { signTestSession } from "./helpers/test-session";

/**
 * One FoxPassport service fee for every ordinary booking. Until a version is
 * activated every price is what it was; once one is, the fee rules and the
 * processing fee can't be charged on top; and a booking keeps the policy it was
 * made under, also for what is added to it later.
 */
const flag = vi.hoisted(() => ({ allowed: true }));
vi.mock("../src/config", async (original) => {
  const real = await original<typeof import("../src/config")>();
  return Object.defineProperty({ ...real }, "UNIFIED_FEE_ACTIVATION_ALLOWED", {
    get: () => flag.allowed,
    enumerable: true,
  });
});
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const app = (await import("../src/app")).default;
const PricingSvc = (await import("../src/modules/pricing/pricing.service"))
  .default;
const BookingSvc = (await import("../src/modules/booking/booking.service"))
  .default;
const AssetBookingSvc = (
  await import("../src/modules/asset-booking/asset-booking.service")
).default;
const TransactionStatusSvc = (
  await import("../src/modules/transaction-status/transaction-status.service")
).default;
const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;
const { lineSnapshot } = await import("../src/modules/pricing/event-breakdown");
const EditSvc = (
  await import("../src/modules/booking-edit-request/booking-edit-request.service")
).default;

describe("the FoxPassport service fee", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const DAY = 86_400_000;
  let admin = "";
  let adminId = "";
  let citizen = "";
  let supplier = "";
  let caterer = "";
  let host = "";
  let keptRules: string[] = [];
  let day = 400;

  const call = (method: "get" | "put" | "post" | "delete", path = "") =>
    request(app)
      [method](`/api/v1/admin/platform-fee-configs${path}`)
      .set("Authorization", `Bearer ${admin}`);
  const draft = async (body: object) => {
    const res = await call("put", "/policy/draft").send(body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.data as { id: string; updatedAt: string; version: number };
  };
  const activate = (d: { id: string; updatedAt: string }) =>
    call("post", "/policy/draft/activate").send({
      id: d.id,
      reviewedAt: d.updatedAt,
      approvalReference: "D23, test approval",
    });
  const inForce = async (body: object) => {
    const d = await draft(body);
    const res = await activate(d);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return d.id;
  };

  /** One 1,000 Event line with a 10% commission. */
  const eventLine = async (bookedUnder?: string | null) => {
    const [l] = (
      await PricingSvc.calculateEventBreakdownForLines(
        [{ kind: "service", category: "catering", unitPrice: 1000 }],
        10,
        { bookedUnder },
      )
    ).lines;
    return [l.commission, l.platformFee, l.processingFee, l.lineTotal];
  };
  const direct = async (
    scope: "venue" | "asset" | "service",
    bookedUnder?: string | null,
  ) => {
    const { percent, fixed } = await PricingSvc.directBookingFee({
      scope,
      bookedUnder,
    });
    return [percent, fixed];
  };
  const LEGACY_LINE = [100, 50, 30, 1180];

  const gear = (price = 1000) =>
    prisma.asset.create({
      data: {
        ownerId: supplier,
        category: `policy${run}`,
        name: `Light ${run} ${++day}`,
        description: "x",
        quantity: 5,
        price,
        billingRate: "daily",
        status: "available",
      },
    });
  const bookGear = async (assetId: string) => {
    const start = new Date(Date.now() + DAY * (day += 5));
    return AssetBookingSvc.create({
      assetId,
      userId: citizen,
      startDate: start.toISOString(),
      endDate: new Date(start.getTime() + 2 * DAY).toISOString(),
      quantity: 1,
      fulfillmentType: "pickup",
    });
  };

  beforeAll(async () => {
    keptRules = (
      await prisma.platformFeeConfig.findMany({ select: { id: true } })
    ).map((r) => r.id);
    const person = (tag: string, systemRole: "admin" | "user") =>
      prisma.user.create({
        data: {
          email: `policy_${tag}_${run}@test.com`,
          password: "pw",
          name: tag,
          systemRole,
          isEmailVerified: true,
        },
      });
    const a = await person("admin", "admin");
    adminId = a.id;
    admin = signTestSession({
      userId: a.id,
      email: a.email,
      systemRole: "admin",
    });
    citizen = (await person("citizen", "user")).id;
    supplier = (await person("supplier", "user")).id;
    caterer = (await person("caterer", "user")).id;
    host = (await person("host", "user")).id;
  });

  const clear = async () => {
    flag.allowed = true;
    const events = { event: { clientId: citizen } };
    await prisma.eventAssetTransaction.deleteMany({ where: events });
    await prisma.eventServiceTransaction.deleteMany({ where: events });
    await prisma.payment.deleteMany({
      where: { invoice: { payerId: citizen } },
    });
    await prisma.invoiceItem.deleteMany({
      where: { invoice: { payerId: citizen } },
    });
    await prisma.invoice.deleteMany({ where: { payerId: citizen } });
    await prisma.booking.deleteMany({ where: { userId: citizen } });
    await prisma.event.deleteMany({ where: { clientId: citizen } });
    await prisma.assetBooking.deleteMany({ where: { userId: citizen } });
    await prisma.feePolicyVersion.deleteMany({});
    await prisma.platformFeeConfig.deleteMany({
      where: { id: { notIn: keptRules } },
    });
  };
  afterEach(clear);
  afterAll(async () => {
    await clear();
    const ids = { in: [adminId, citizen, supplier, caterer, host] };
    await prisma.asset.deleteMany({ where: { ownerId: supplier } });
    await prisma.service.deleteMany({ where: { ownerId: ids } });
    await prisma.auditLog.deleteMany({ where: { actorId: ids } });
    await prisma.user.deleteMany({ where: { id: ids } });
  });

  it("changes no price until a version is activated", async () => {
    expect(await eventLine()).toEqual(LEGACY_LINE);
    await draft({ percentage: 11 });
    expect(await eventLine()).toEqual(LEGACY_LINE);
    for (const s of ["venue", "asset", "service"] as const)
      expect(await direct(s)).toEqual([5, 0]);

    const { body } = await call("get", "/policy");
    expect(body.data).toMatchObject({ mode: "legacy", current: null });
    expect(body.data.comparison[0]).toMatchObject({
      scope: "event",
      now: { percentage: 5, processingPercentage: 3 },
      draft: { percentage: 11, processingPercentage: 0 },
    });
  });

  it("can't be activated before it is approved", async () => {
    flag.allowed = false;
    const res = await activate(await draft({ percentage: 11 }));
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("FEE_POLICY_NOT_APPROVED");
    expect(await eventLine()).toEqual(LEGACY_LINE);
  });

  it("activates only the draft the admin read", async () => {
    const first = await draft({ percentage: 11 });
    await new Promise((r) => setTimeout(r, 5));
    await draft({ percentage: 20 });
    const res = await activate(first);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("FEE_POLICY_DRAFT_CHANGED");
    expect(await eventLine()).toEqual(LEGACY_LINE);
  });

  it("charges one fee everywhere, whatever the separate fees are set to", async () => {
    await prisma.platformFeeConfig.createMany({
      data: [
        {
          name: "p",
          transactionType: "event_processing",
          percentage: 9,
          priority: 5000,
        },
        {
          name: "e",
          transactionType: "event_item",
          category: "service",
          percentage: 8,
          priority: 5000,
        },
        {
          name: "v",
          transactionType: "venue",
          percentage: 7,
          fixedAmount: 50,
          priority: 5000,
        },
        { name: "any", percentage: 6, fixedAmount: 40, priority: 4000 },
      ],
    });
    expect(await direct("venue")).toEqual([7, 50]);
    await inForce({ percentage: 11 });
    // The commission is on the Supplier's price only, and so is the fee.
    expect(await eventLine()).toEqual([100, 110, 0, 1210]);
    for (const s of ["venue", "asset", "service"] as const)
      expect(await direct(s)).toEqual([11, 0]);
  });

  it("uses a rate of its own for one kind only when that is turned on", async () => {
    const overrides = { event: 11.5, venue: 0 };
    await inForce({ percentage: 11, overridesEnabled: false, overrides });
    expect(await direct("venue")).toEqual([11, 0]);
    await inForce({ percentage: 11, overridesEnabled: true, overrides });
    expect(await direct("venue")).toEqual([0, 0]);
    expect(await direct("asset")).toEqual([11, 0]);
    expect((await eventLine())[1]).toBe(115);
  });

  it("leaves sponsorships on their own fee, and freezes the replaced ones", async () => {
    await inForce({ percentage: 11 });
    const set = (key: string) =>
      call("put", `/settings/${key}`).send({ percentage: 7 });
    const refused = await set("event_processing");
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("FEE_POLICY_UNIFIED");
    expect((await set("sponsorship")).status).toBe(200);
    const price = await PricingSvc.calculatePrice(1000, {
      transactionType: "sponsorship",
    });
    expect(price.finalAmount).toBe(1070);
    const settings = (await call("get", "/settings")).body.data as {
      key: string;
      inForce: boolean;
    }[];
    expect(settings.filter((s) => s.inForce).map((s) => s.key)).toEqual([
      "sponsorship",
    ]);
  });

  it("goes back to the separate fees, and says so in the history", async () => {
    await inForce({ percentage: 11 });
    flag.allowed = false; // Going back never waits for the switch.
    const res = await call("post", "/policy/legacy").send({
      approvalReference: "Rollback test",
    });
    expect(res.status).toBe(200);
    expect(await eventLine()).toEqual(LEGACY_LINE);
    expect(await direct("asset")).toEqual([5, 0]);
    const { history } = (await call("get", "/policy")).body.data;
    expect(history.map((h: { mode: string }) => h.mode)).toEqual([
      "legacy",
      "unified",
    ]);
    const again = await call("post", "/policy/legacy").send({
      approvalReference: "Rollback test",
    });
    expect(again.status).toBe(409);
  });

  it("never changes a version that priced bookings", async () => {
    const id = await inForce({ percentage: 11 });
    await expect(
      prisma.feePolicyVersion.update({
        where: { id },
        data: { percentage: 1 },
      }),
    ).rejects.toThrow(/cannot be changed/);
  });

  it("is for admins only", async () => {
    const res = await request(app)
      .put("/api/v1/admin/platform-fee-configs/policy/draft")
      .set(
        "Authorization",
        `Bearer ${signTestSession({ userId: citizen, email: `policy_citizen_${run}@test.com`, systemRole: "user" })}`,
      )
      .send({ percentage: 1 });
    expect(res.status).toBe(403);
  });

  it("keeps a direct booking's policy when it is changed later", async () => {
    const item = await gear();
    const before = await bookGear(item.id);
    expect([
      Number(before.totalAmount),
      Number(before.platformFeeAmount),
    ]).toEqual([2100, 100]);
    const id = await inForce({ percentage: 11 });
    const after = await bookGear(item.id);
    expect([
      Number(after.totalAmount),
      Number(after.platformFeeAmount),
    ]).toEqual([2220, 220]);
    const row = await prisma.assetBooking.findUniqueOrThrow({
      where: { id: after.id },
    });
    expect(row.feePolicyId).toBe(id);
    await inForce({ percentage: 20 });
    // Only a paid booking can be changed.
    await prisma.assetBooking.updateMany({
      where: { userId: citizen },
      data: { paymentStatus: "paid" },
    });

    // One more unit for the two days: 2,000 at each booking's own fee.
    const adding = async (bookingId: string) =>
      (
        await EditSvc.preview({
          bookingKind: "asset",
          bookingId,
          requestedById: citizen,
          proposedQuantity: 2,
        } as Parameters<typeof EditSvc.preview>[0])
      ).priceDelta;
    expect(await adding(before.id)).toBe(2100);
    expect(await adding(after.id)).toBe(2220);
  });

  it("keeps an Event's policy for items added later", async () => {
    const event = async (feePolicyId: string | null) => {
      const startAt = new Date(Date.now() + DAY * (day += 5));
      const endAt = new Date(startAt.getTime() + 2 * DAY);
      const e = await prisma.event.create({
        data: {
          clientId: citizen,
          organizerId: supplier,
          name: `Party ${run} ${day}`,
          description: "x",
          eventCategory: "corporate",
          startAt,
          endAt,
          guestCount: 10,
          commissionPct: 10,
          totalAmount: 0,
          feePolicyId,
        },
      });
      return prisma.booking.create({
        data: {
          eventId: e.id,
          userId: citizen,
          guestCount: 10,
          totalAmount: 0,
          status: "pending",
          startAt,
          endAt,
        },
      });
    };
    const item = await gear();
    const adds = async (bookingId: string) => {
      const p = await BookingSvc.previewAddedItems({
        bookingId,
        userId: citizen,
        kind: "asset",
        itemIds: [item.id],
        quantity: 1,
      });
      return p.items[0].newTotalAmount;
    };
    const older = await event(null);
    const id = await inForce({ percentage: 11 });
    const newer = await event(id);
    await inForce({ percentage: 20 });
    // 2,000 + 10% commission, then 5% + 3% or the one 11%.
    expect(await adds(older.id)).toBe(2360);
    expect(await adds(newer.id)).toBe(2420);
  });

  it("shows what an extra adds to a package before booking, fees included", async () => {
    const template = await prisma.eventTemplate.create({
      data: {
        ownerId: supplier,
        name: `Package ${run}`,
        description: "x",
        category: "corporate",
        status: "published",
        isPublic: true,
      },
    });
    try {
      await prisma.user.update({
        where: { id: supplier },
        data: { commissionPct: 10 },
      });
      const item = await gear();
      const ask = async (extra = "") => {
        const res = await request(app)
          .get(
            `/api/v1/bookings/package-extra-prices?templateId=${template.id}&kind=asset&itemIds=${item.id}${extra}`,
          )
          .set("Authorization", `Bearer ${admin}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        return res.body.data.items[0].amount;
      };
      const twoDays =
        "&startAt=2027-05-01T00:00:00Z&endAt=2027-05-03T00:00:00Z";
      expect(await ask()).toBe(1180);
      expect(await ask(twoDays)).toBe(2360);
      await inForce({ percentage: 11 });
      expect(await ask()).toBe(1210);
    } finally {
      await prisma.user.update({
        where: { id: supplier },
        data: { commissionPct: 0 },
      });
      await prisma.eventTemplate.delete({ where: { id: template.id } });
    }
  });

  it("stores the policy with a booked package, at the price quoted", async () => {
    const id = await inForce({ percentage: 11 });
    const breakdown = await PricingSvc.calculatePackageBreakdown({
      template: {
        templateVenues: [],
        templateAssets: [],
        templateServices: [
          {
            id: "line",
            service: {
              id: "s",
              price: 1000,
              category: "catering",
              billingRate: "daily",
              ownerId: supplier,
            },
          },
        ],
      } as never,
      commissionPct: 10,
      startAt: new Date("2027-05-01T00:00:00Z"),
      endAt: new Date("2027-05-03T00:00:00Z"),
      billing: "per_event",
      eventPrice: 3000,
    });
    // Sold for 3,000: the Supplier's 2,000, one 11% fee, the rest commission.
    expect(breakdown).toMatchObject({
      feePolicyId: id,
      itemsTotal: 2000,
      platformFee: 220,
      processingFee: 0,
      commissionTotal: 780,
      total: 3000,
    });
  });

  it.each([
    ["the separate fees", null],
    ["the one service fee", 11],
  ] as const)(
    "accounts for every peso of a mixed package under %s",
    async (_, percentage) => {
      const service = (
        ownerId: string,
        price: number,
        billingRate: "hourly" | "one_time",
      ) =>
        prisma.service.create({
          data: {
            ownerId,
            category: "catering",
            name: `Service ${run} ${++day}`,
            description: "x",
            price,
            billingRate,
            status: "available",
          },
        });
      const feePolicyId =
        percentage === null ? null : await inForce({ percentage });

      // Sold: two pieces of daily gear and an hourly service, 6 hours.
      const startAt = new Date(Date.now() + DAY * (day += 5));
      const endAt = new Date(startAt.getTime() + 6 * 3_600_000);
      const light = await gear(333.33);
      const cook = await service(caterer, 217.77, "hourly");
      const sold = await PricingSvc.calculateEventBreakdownForLines(
        [
          {
            kind: "asset",
            category: light.category,
            unitPrice: 333.33,
            quantity: 2,
          },
          { kind: "service", category: cook.category, unitPrice: 1306.62 },
        ],
        12.5,
      );
      const event = await prisma.event.create({
        data: {
          clientId: citizen,
          organizerId: host,
          name: `Mixed ${run} ${day}`,
          description: "x",
          eventCategory: "corporate",
          startAt,
          endAt,
          guestCount: 10,
          commissionPct: 12.5,
          itemsTotal: sold.itemsTotal,
          hostMarkupAmount: sold.commissionTotal,
          platformFeeAmount: sold.platformFee,
          processingFeeAmount: sold.processingFee,
          totalAmount: sold.total,
          feePolicyId,
        },
      });
      const booking = await prisma.booking.create({
        data: {
          eventId: event.id,
          userId: citizen,
          guestCount: 10,
          totalAmount: sold.total,
          hostMarkup: sold.commissionTotal,
          platformFee: sold.platformFee,
          processingFee: sold.processingFee,
          status: "pending",
          startAt,
          endAt,
        },
      });
      const { category: _a, ...lightLine } = lineSnapshot(sold.lines[0]);
      const { category: _b, ...cookLine } = lineSnapshot(sold.lines[1]);
      const of = {
        eventId: event.id,
        bookingId: booking.id,
        status: "approved" as const,
      };
      await prisma.eventAssetTransaction.create({
        data: {
          ...of,
          ...lightLine,
          assetId: light.id,
          providerId: supplier,
          quantity: 2,
        },
      });
      await prisma.eventServiceTransaction.create({
        data: { ...of, ...cookLine, serviceId: cook.id, providerId: caterer },
      });

      const cents = (v: { toString(): string } | number | null) =>
        Math.round(Number(v ?? 0) * 100);
      /** The total, after checking it against its parts and who is paid. */
      const total = async () => {
        const b = await prisma.booking.findUniqueOrThrow({
          where: { id: booking.id },
          include: { event: true },
        });
        const fees = cents(b.platformFee) + cents(b.processingFee);
        expect(cents(b.event.totalAmount)).toBe(cents(b.totalAmount));
        expect(cents(b.event.itemsTotal) + cents(b.hostMarkup) + fees).toBe(
          cents(b.totalAmount),
        );
        if (percentage !== null) expect(cents(b.processingFee)).toBe(0);
        return { total: cents(b.totalAmount), fees };
      };
      const owed = async () => {
        const { dues } = await PayoutSvc.duesForBookings([booking.id]);
        return dues.reduce((sum, d) => sum + cents(d.amount), 0);
      };
      const add = async (
        kind: "asset" | "service",
        itemId: string,
        quantity = 1,
      ) => {
        const { items } = await BookingSvc.previewAddedItems({
          bookingId: booking.id,
          userId: citizen,
          kind,
          itemIds: [itemId],
          quantity,
        });
        const line = (await BookingSvc.addAdHocItem({
          bookingId: booking.id,
          userId: citizen,
          kind,
          itemId,
          quantity,
          idempotencyKey: `k-${Math.random()}`,
        })) as { id: string };
        // What it was shown to cost is what it costs.
        expect((await total()).total).toBe(cents(items[0].newTotalAmount));
        return line.id;
      };
      const answer = (
        id: string,
        kind: "asset" | "service",
        action: "confirm" | "reject" | "cancel",
        by = supplier,
      ) =>
        prisma.$transaction((tx) =>
          TransactionStatusSvc.transition(tx, {
            id,
            kind,
            action,
            actorId: action === "cancel" ? citizen : by,
          }),
        );

      const start = await total();
      expect((await owed()) + start.fees).toBe(start.total);

      // The policy changes while the customer is still choosing.
      await inForce({ percentage: 20 });
      const speakers = await add("asset", (await gear(149.99)).id, 3);
      const withSpeakers = await total();
      const dj = await add(
        "service",
        (await service(caterer, 83.33, "hourly")).id,
      );
      const cake = await add(
        "service",
        (await service(supplier, 1250.05, "one_time")).id,
      );
      await answer(speakers, "asset", "confirm");
      await answer(dj, "service", "confirm", caterer);
      await answer(cake, "service", "confirm");
      const full = await total();
      expect((await owed()) + full.fees).toBe(full.total);

      // One is removed, one is turned down: neither is paid for or paid out.
      await answer(dj, "service", "cancel");
      await answer(cake, "service", "cancel");
      expect(await total()).toEqual(withSpeakers);
      const refused = await add("asset", (await gear(77.77)).id);
      await answer(refused, "asset", "reject");
      expect(await total()).toEqual(withSpeakers);
      expect((await owed()) + withSpeakers.fees).toBe(withSpeakers.total);

      await answer(speakers, "asset", "cancel");
      expect(await total()).toEqual(start);
    },
  );
});
