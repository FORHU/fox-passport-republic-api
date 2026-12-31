import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import request from "supertest";
import { PayoutSourceType, Prisma } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { only } from "./helpers/cleanup";
import { signTestSession } from "./helpers/test-session";

/**
 * api#938: a partial refund takes only the Supplier's part of it off their
 * payout, and a refund made in Stripe's dashboard is found, recorded once and
 * taken off the right payout. When it isn't clear whose it was, the payouts of
 * that booking wait for an admin. Real database; a Stripe that keeps count.
 */
interface AtStripe {
  id: string;
  payment_intent: string;
  amount: number;
  currency: string;
  status: string;
  created: number;
  metadata: Record<string, string>;
}
// CI sets none, and the webhook refuses to run without one.
vi.hoisted(() => {
  process.env.STRIPE_WEBHOOK_SECRET ||= "whsec_test_secret";
});
const bank = vi.hoisted(() => ({
  refunds: [] as AtStripe[],
  transfers: [] as {
    id: string;
    amount: number;
    destination: string;
    metadata: { payoutId: string };
  }[],
  reversals: [] as {
    id: string;
    transfer: string;
    amount: number;
    metadata: Record<string, string>;
  }[],
}));
vi.mock("stripe", () => {
  let n = 0;
  const list = <T>(data: T[]) => ({
    data,
    async *[Symbol.asyncIterator]() {
      yield* data;
    },
  });
  return {
    default: class {
      webhooks = {
        constructEvent: (body: Buffer) => JSON.parse(body.toString()),
      };
      paymentIntents = { retrieve: async () => ({}), cancel: vi.fn() };
      refunds = {
        list: (q: { payment_intent?: string }) =>
          list(
            bank.refunds.filter(
              (r) => !q.payment_intent || r.payment_intent === q.payment_intent,
            ),
          ),
        retrieve: async (id: string) => bank.refunds.find((r) => r.id === id),
        create: async (a: {
          payment_intent: string;
          amount: number;
          metadata: Record<string, string>;
        }) => {
          const r = {
            id: `re_ours_${++n}_${Math.random()}`,
            currency: "php",
            status: "succeeded",
            created: Math.floor(Date.now() / 1000),
            ...a,
          };
          bank.refunds.push(r);
          return r;
        },
      };
      transfers = {
        create: async (a: {
          amount: number;
          destination: string;
          metadata: { payoutId: string };
        }) => {
          const t = { id: `tr_out_${++n}_${Math.random()}`, ...a };
          bank.transfers.push(t);
          return t;
        },
        list: () => list(bank.transfers),
        createReversal: async (
          transfer: string,
          a: { amount: number; metadata: Record<string, string> },
        ) => {
          const r = { id: `trr_${++n}_${Math.random()}`, transfer, ...a };
          bank.reversals.push(r);
          return r;
        },
        listReversals: (transfer: string) =>
          list(bank.reversals.filter((r) => r.transfer === transfer)),
      };
    },
  };
});
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const app = (await import("../src/app")).default;
const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;
const Outside = (await import("../src/modules/refund/outside-refund.service"))
  .default;
const AdminSvc = (await import("../src/modules/admin/admin.service")).default;
const { sendDueRefunds } = await import("../src/modules/refund/refund-outbox");
const { roomLeft } = await import("../src/modules/refund/refund-room");
const EventCheckoutSvc = (
  await import("../src/modules/payment/event-checkout.service")
).default;
const { cancelItemBooking } =
  await import("../src/modules/refund/item-booking-refund");
const { eventBreakdownSnapshot } =
  await import("../src/modules/payment/event-breakdown-snapshot");

describe("partial refunds and refunds made in Stripe (api#938)", () => {
  const run = Math.random().toString(36).slice(2, 9);
  const users: string[] = [];
  const ids: Record<string, string> = {};
  let asset = "";
  let venue = "";
  let n = 0;

  const person = async (tag: string, extra: object = {}) => {
    const { id } = await prisma.user.create({
      data: {
        email: `out-${tag}-${run}@example.com`,
        password: "pw",
        name: tag,
        stripeAccountId: `acct_${tag}_${run}`,
        stripePayoutsEnabled: true,
        ...extra,
      },
    });
    users.push(id);
    return (ids[tag] = id);
  };
  beforeAll(async () => {
    await person("citizen");
    await person("supplier");
    await person("other");
    await person("host", { roleType: ["eventFoxer"] });
    await person("investor");
    await person("admin", { systemRole: "admin" });
    asset = (
      await prisma.asset.create({
        data: {
          ownerId: ids.supplier,
          category: "led_screens",
          name: `Light ${run}`,
          description: "x",
          quantity: 50,
          price: 1000,
          billingRate: "daily",
          status: "available",
        },
      })
    ).id;
    venue = (
      await prisma.venue.create({
        data: {
          name: `Hall ${run}`,
          mayorId: ids.other,
          address: "1 Test Street",
          city: "Test City",
          country: "Philippines",
          description: "x",
          category: "convention_center",
          capacity: 100,
          price: 1000,
          billingRate: "hourly",
        },
      })
    ).id;
  });
  beforeEach(() => {
    bank.refunds.length = 0;
    bank.transfers.length = 0;
    bank.reversals.length = 0;
  });
  afterAll(async () => {
    const mine = { in: users };
    await prisma.payoutDeduction.deleteMany({ where: { providerId: mine } });
    await prisma.payout.deleteMany({ where: { providerId: mine } });
    const payments = {
      OR: [{ invoice: { payerId: mine } }, { assetBooking: { userId: mine } }],
    };
    await prisma.refund.deleteMany({
      where: {
        OR: [
          { payment: payments },
          { assetBooking: { userId: mine } },
          { booking: { userId: mine } },
        ],
      },
    });
    await prisma.payment.deleteMany({ where: payments });
    await prisma.invoiceItem.deleteMany({
      where: { invoice: { payerId: mine } },
    });
    await prisma.invoice.deleteMany({ where: { payerId: mine } });
    const ofMine = { where: { event: { clientId: mine } } };
    await prisma.eventAssetTransaction.deleteMany(ofMine);
    await prisma.eventVenueTransaction.deleteMany(ofMine);
    await prisma.booking.deleteMany({ where: { userId: mine } });
    await prisma.assetBooking.deleteMany({ where: { userId: mine } });
    await prisma.event.deleteMany({ where: { clientId: mine } });
    await prisma.partnerInvestment.deleteMany({ where: { partnerId: mine } });
    await prisma.asset.deleteMany({ where: { id: only(asset) } });
    await prisma.venue.deleteMany({ where: { id: only(venue) } });
    await prisma.auditLog.deleteMany({ where: { actorId: mine } });
    await prisma.user.deleteMany({ where: { id: mine } });
  });

  /** An admin refunds [pesos] of a payment in Stripe's dashboard. */
  const inDashboard = (intent: string, pesos: number, status = "succeeded") => {
    const r = {
      id: `re_out_${++n}_${run}`,
      payment_intent: intent,
      amount: Math.round(pesos * 100),
      currency: "php",
      status,
      created: Math.floor(Date.now() / 1000) + n,
      metadata: {},
    };
    bank.refunds.push(r);
    return r;
  };
  const webhook = async (type: string, object: object) => {
    const res = await request(app)
      .post("/api/v1/payments/webhook")
      .set("stripe-signature", "x")
      .set("Content-Type", "application/json")
      .send(
        JSON.stringify({ id: `evt_${++n}_${run}`, type, data: { object } }),
      );
    expect(res.status).toBe(200);
  };
  /** Stripe tells us a charge was refunded, with its running total. */
  const told = (intent: string, whole: number) => {
    const back = bank.refunds
      .filter((r) => r.payment_intent === intent && r.status === "succeeded")
      .reduce((s, r) => s + r.amount, 0);
    return webhook("charge.refunded", {
      id: `ch_${intent}`,
      payment_intent: intent,
      amount_refunded: back,
      refunded: back >= whole * 100,
      currency: "php",
    });
  };
  /** What someone has in the end for one source, by the ledger. */
  const kept = async (sourceId: string, providerId: string) => {
    const p = await prisma.payout.findFirst({
      where: { sourceId, providerId },
    });
    if (!p) return null;
    return p.failureReason === "source_refunded"
      ? 0
      : p.payoutAmount.sub(p.reversedAmount).toNumber();
  };
  const atStripe = () =>
    (bank.transfers.reduce((s, t) => s + t.amount, 0) -
      bank.reversals.reduce((s, r) => s + r.amount, 0)) /
    100;

  describe("of a gear booking", () => {
    /** 1,050 paid: 1,000 for the Supplier and 50 for FoxPassport. */
    const booked = async (status: "completed" | "confirmed" = "completed") => {
      const intent = `pi_gear_${++n}_${run}`;
      const at = new Date(Date.now() - 86_400_000 * (40 + n));
      const b = await prisma.assetBooking.create({
        data: {
          userId: ids.citizen,
          assetId: asset,
          quantity: 1,
          startDate: at,
          endDate: new Date(at.getTime() + 3_600_000),
          status,
          paymentStatus: "paid",
          stripePaymentId: intent,
          paymentTransactionId: intent,
          totalAmount: 1050,
          platformFeeAmount: 50,
        },
      });
      await prisma.payment.create({
        data: {
          assetBookingId: b.id,
          providerReference: intent,
          method: "card",
          amount: 1050,
          status: "paid",
          paidAt: new Date(),
        },
      });
      return { id: b.id, intent };
    };
    const pay = (id: string) => PayoutSvc.createPayoutsForAssetBooking(id);

    it("takes the Supplier's part off a payout that waits for their account", async () => {
      const b = await booked();
      const off = { stripePayoutsEnabled: false };
      await prisma.user.update({ where: { id: ids.supplier }, data: off });
      await pay(b.id);
      inDashboard(b.intent, 105);
      await told(b.intent, 1050);
      await told(b.intent, 1050);

      const p = await prisma.payout.findFirstOrThrow({
        where: { sourceId: b.id },
      });
      expect(p.failureReason).toBe("not_onboarded");
      expect(p.payoutAmount.toNumber()).toBe(900);

      await prisma.user.update({
        where: { id: ids.supplier },
        data: { stripePayoutsEnabled: true },
      });
      await PayoutSvc.retryNotOnboardedForUser(ids.supplier);
      expect(atStripe()).toBe(900);
    });

    it.each(["before", "after"])(
      "counts two dashboard refunds made %s the payout, once each",
      async (when) => {
        const b = await booked();
        if (when === "after") await pay(b.id);
        inDashboard(b.intent, 105);
        await told(b.intent, 1050);
        inDashboard(b.intent, 210);
        await Promise.all([told(b.intent, 1050), told(b.intent, 1050)]);
        if (when === "before") await pay(b.id);

        expect(await kept(b.id, ids.supplier)).toBe(700);
        expect(atStripe()).toBe(700);
        expect(
          await prisma.refund.count({
            where: { assetBookingId: b.id, external: true },
          }),
        ).toBe(2);
        expect(
          await prisma.payment.findUnique({
            where: { providerReference: b.intent },
          }),
        ).toMatchObject({ status: "partially_refunded" });
      },
    );

    it("takes back all of it when all was refunded", async () => {
      const b = await booked();
      await pay(b.id);
      inDashboard(b.intent, 1050);
      await told(b.intent, 1050);
      expect(await kept(b.id, ids.supplier)).toBe(0);
      expect(atStripe()).toBe(0);
    });

    it("waits until a dashboard refund has gone through", async () => {
      const b = await booked();
      await pay(b.id);
      const r = inDashboard(b.intent, 105, "pending");
      await webhook("charge.refunded", {
        id: `ch_${b.intent}`,
        payment_intent: b.intent,
        amount_refunded: r.amount,
        refunded: false,
        currency: "php",
      });
      expect(atStripe()).toBe(1000);
      r.status = "succeeded";
      await webhook("refund.updated", r);
      await webhook("refund.updated", r);
      expect(atStripe()).toBe(900);
    });

    it("finds one whose webhook never came", async () => {
      const b = await booked();
      await pay(b.id);
      inDashboard(b.intent, 105);
      inDashboard(`pi_of_somebody_else_${run}`, 10);
      await Outside.importMissed();
      await Outside.importMissed();
      expect(atStripe()).toBe(900);
    });

    it("never gives back more than is left when the booking is cancelled later", async () => {
      const b = await booked("confirmed");
      inDashboard(b.intent, 300);
      await told(b.intent, 1050);
      await cancelItemBooking(
        "asset",
        (tx) =>
          tx.assetBooking.update({
            where: { id: b.id },
            data: { status: "cancelled" },
          }),
        async () => ({
          amount: new Prisma.Decimal(1050),
          reason: "Cancelled",
        }),
      );
      expect(bank.refunds.reduce((s, r) => s + r.amount, 0)).toBe(105000);
      // Ours names itself, so it isn't taken for a dashboard one.
      await told(b.intent, 1050);
      expect(
        await prisma.refund.count({ where: { assetBookingId: b.id } }),
      ).toBe(2);
    });

    it("leaves a payout with a debt noted by the old rule to an admin", async () => {
      const b = await booked();
      await pay(b.id);
      await prisma.payout.updateMany({
        where: { sourceId: b.id },
        data: { itemRefundAmount: 105 },
      });
      inDashboard(b.intent, 105);
      await told(b.intent, 1050);
      expect(atStripe()).toBe(1000);
    });

    it("counts a transfer taken back in the dashboard once", async () => {
      const b = await booked();
      await pay(b.id);
      const [t] = bank.transfers;
      bank.reversals.push({
        id: `trr_out_${run}`,
        transfer: t.id,
        amount: 40000,
        metadata: {},
      });
      await webhook("transfer.reversed", { id: t.id });
      await webhook("transfer.reversed", { id: t.id });
      expect(await kept(b.id, ids.supplier)).toBe(600);

      inDashboard(b.intent, 1050);
      await told(b.intent, 1050);
      expect(atStripe()).toBe(0);
      expect(await kept(b.id, ids.supplier)).toBe(0);
    });

    it.each(["refund webhook first", "reversal webhook first"])(
      "counts a matching dashboard refund and transfer reversal once when the %s",
      async (first) => {
        const b = await booked();
        await pay(b.id);
        const [t] = bank.transfers;
        const reversal = {
          id: `trr_match_${first.replaceAll(" ", "_")}_${run}`,
          transfer: t.id,
          amount: 40000,
          metadata: {},
        };
        inDashboard(b.intent, 420);
        bank.reversals.push(reversal);

        if (first === "reversal webhook first") {
          await webhook("transfer.reversed", { id: t.id });
          await told(b.intent, 1050);
        } else {
          await told(b.intent, 1050);
          await webhook("transfer.reversed", { id: t.id });
        }

        const payout = await prisma.payout.findFirstOrThrow({
          where: { sourceId: b.id, providerId: ids.supplier },
        });
        expect(payout.reversedAmount.toNumber()).toBe(400);
        expect(await kept(b.id, ids.supplier)).toBe(600);
        expect(atStripe()).toBe(600);
      },
    );

    it.each(["refund webhook first", "reversal webhook first"])(
      "does not reuse a dashboard reversal for a later same-size refund when the %s",
      async (first) => {
        const b = await booked();
        await pay(b.id);
        const [t] = bank.transfers;
        const reversal = {
          id: `trr_reused_${first.replaceAll(" ", "_")}_${run}`,
          transfer: t.id,
          amount: 40000,
          metadata: {},
        };
        inDashboard(b.intent, 420);
        bank.reversals.push(reversal);

        if (first === "reversal webhook first") {
          await webhook("transfer.reversed", { id: t.id });
          await told(b.intent, 1050);
        } else {
          await told(b.intent, 1050);
          await webhook("transfer.reversed", { id: t.id });
        }

        inDashboard(b.intent, 420);
        await told(b.intent, 1050);

        expect(atStripe()).toBe(200);
        expect(await kept(b.id, ids.supplier)).toBe(200);
      },
    );
  });

  describe("of an Event", () => {
    const parts = (price: number) => ({
      price,
      commissionPct: 10,
      commission: price * 0.1,
      platformFeePct: 5,
      platformFee: price * 0.05,
      processingFee: price * 0.05,
      lineTotal: price * 1.2,
    });
    /** Gear of 1,000 (and a venue of 2,000), each charged 20% more. */
    const booked = async (withVenue = true) => {
      const at = new Date(Date.now() - 86_400_000 * (200 + ++n * 3));
      const time = { startAt: at, endAt: new Date(at.getTime() + 3_600_000) };
      const total = withVenue ? 3600 : 1200;
      const event = await prisma.event.create({
        data: {
          clientId: ids.citizen,
          organizerId: ids.host,
          name: `Gala ${run} ${n}`,
          description: "x",
          eventCategory: "corporate",
          guestCount: 10,
          totalAmount: total,
          hostMarkupAmount: 0,
          commissionPct: 10,
          ...time,
        },
      });
      const booking = await prisma.booking.create({
        data: {
          eventId: event.id,
          userId: ids.citizen,
          guestCount: 10,
          totalAmount: total,
          status: "completed",
          ...time,
        },
      });
      const on = {
        eventId: event.id,
        bookingId: booking.id,
        status: "approved" as const,
      };
      const gear = await prisma.eventAssetTransaction.create({
        data: {
          ...on,
          assetId: asset,
          providerId: ids.supplier,
          agreedPrice: 1000,
          commissionAmount: 100,
          periods: 1,
          quantity: 1,
        },
      });
      const hall = withVenue
        ? await prisma.eventVenueTransaction.create({
            data: {
              ...on,
              venueId: venue,
              providerId: ids.other,
              agreedPrice: 2000,
              commissionAmount: 200,
            },
          })
        : null;
      const lines = [
        { sourceId: gear.id, ...parts(1000) },
        ...(hall ? [{ sourceId: hall.id, ...parts(2000) }] : []),
      ];
      const sum = (
        k: "price" | "commission" | "platformFee" | "processingFee",
      ) => lines.reduce((s, l) => s + l[k], 0);
      const intent = `pi_event_${booking.id}`;
      await prisma.invoice.create({
        data: {
          payerId: ids.citizen,
          subtotalAmount: total,
          discountedSubtotal: total,
          grossAmount: total,
          currency: "PHP",
          status: "paid",
          platformFeeSnapshot: eventBreakdownSnapshot({
            itemsTotal: sum("price"),
            commissionTotal: sum("commission"),
            platformFee: sum("platformFee"),
            processingFee: sum("processingFee"),
            total,
            lines,
          }),
          items: {
            create: lines.map((l) => ({
              amount: l.lineTotal,
              description: "line",
              sourceType:
                l.sourceId === gear.id
                  ? ("event_asset_transaction" as const)
                  : ("event_venue_transaction" as const),
              sourceId: l.sourceId,
            })),
          },
          payments: {
            create: {
              amount: total,
              method: "stripe",
              status: "paid",
              providerReference: intent,
              paidAt: new Date(Date.now() - 60_000),
            },
          },
        },
      });
      return {
        booking: booking.id,
        gear: gear.id,
        hall: hall?.id ?? "",
        intent,
        total,
      };
    };
    type Booked = Awaited<ReturnType<typeof booked>>;
    const pay = (e: Booked) =>
      PayoutSvc.createPayoutsForEventBooking(e.booking);
    const shares = async (e: Booked) => [
      await kept(e.gear, ids.supplier),
      await kept(e.hall, ids.other),
      await kept(e.booking, ids.host),
    ];
    const token = (who: string, systemRole: "admin" | "user" = "admin") =>
      `Bearer ${signTestSession({ userId: ids[who], email: `${who}@example.com`, systemRole })}`;
    const assign = (refundId: string, body: object, as = token("admin")) =>
      request(app)
        .post(`/api/v1/admin/refunds/${refundId}/assign`)
        .set("Authorization", as)
        .send(body);
    const imported = (r: AtStripe) =>
      prisma.refund.findUniqueOrThrow({ where: { providerReference: r.id } });

    it("holds the payouts of that booking only, until an admin says what it was for", async () => {
      const e = await booked();
      const another = await booked();
      const r = inDashboard(e.intent, 600);
      await told(e.intent, e.total);
      await told(e.intent, e.total);
      await pay(e);
      await pay(another);

      expect(atStripe()).toBe(3300); // the other booking's
      const p = await prisma.payout.findFirstOrThrow({
        where: { sourceId: e.gear },
      });
      expect(p.status).toBe("pending");
      await expect(
        PayoutSvc.retryPayout(p.id, { userId: ids.admin, email: "a@b.c" }),
      ).rejects.toMatchObject({ code: "PAYOUT_REFUND_UNASSIGNED" });

      const { id } = await imported(r);
      const waiting = await request(app)
        .get("/api/v1/admin/refunds/unassigned")
        .set("Authorization", token("admin"));
      expect(
        waiting.body.data.find((x: { refundId: string }) => x.refundId === id),
      ).toMatchObject({
        amount: 600,
        items: [
          { id: e.gear, name: `Light ${run}`, paid: 1200 },
          { id: e.hall, name: `Hall ${run}`, paid: 2400 },
        ],
      });

      const twice = await Promise.all([
        assign(id, { for: "line", lineId: e.gear }),
        assign(id, { for: "line", lineId: e.gear }),
      ]);
      expect(twice.map((x) => x.status).sort()).toEqual([200, 409]);
      // Half of the gear's 1,200: half of its price and of its commission.
      expect(await shares(e)).toEqual([500, 2000, 250]);
      expect(atStripe()).toBe(3300 + 2750);
      const audit = await prisma.auditLog.findMany({
        where: { action: "refund.assign", targetId: id },
      });
      expect(audit.map((a) => a.outcome).sort()).toEqual([
        "allowed",
        "refused",
      ]);

      // And no more of that item can be refunded than is left.
      await expect(
        AdminSvc.createItemizedRefund({
          kind: "asset",
          transactionId: e.gear,
          amount: 601,
          reason: "x",
          adminId: ids.admin,
          idempotencyKey: `k-${n}`,
        }),
      ).rejects.toThrow("remaining: 600");
    });

    it("spreads it over everyone when it was for the whole booking, investors too", async () => {
      const e = await booked();
      await prisma.partnerInvestment.create({
        data: {
          partnerId: ids.investor,
          type: "venue_equity",
          title: "Stage",
          description: "x",
          monetaryValue: 1000,
          targetVenueId: venue,
          status: "active",
          revenueSharePercent: 20,
          ownerAcceptedAt: new Date(),
        },
      });
      await pay(e);
      await prisma.partnerInvestment.deleteMany({
        where: { partnerId: ids.investor },
      });
      const r = inDashboard(e.intent, 360);
      await told(e.intent, e.total);
      const { id } = await imported(r);
      expect((await assign(id, { for: "booking" })).status).toBe(200);

      // A tenth of what was paid, so a tenth of what each one got.
      expect(await shares(e)).toEqual([900, 1440, 270]);
      expect(await kept(e.hall, ids.investor)).toBe(360);
      expect(atStripe()).toBe(2970);
    });

    it("takes it off nobody when FoxPassport bears it", async () => {
      const e = await booked();
      const r = inDashboard(e.intent, 100);
      await told(e.intent, e.total);
      await pay(e);
      expect(atStripe()).toBe(0);
      const { id } = await imported(r);
      expect((await assign(id, { for: "platform" })).status).toBe(200);
      expect(await shares(e)).toEqual([1000, 2000, 300]);
      expect(atStripe()).toBe(3300);
    });

    it("needs nobody when everything was refunded, also in two parts", async () => {
      const e = await booked();
      await pay(e);
      const first = inDashboard(e.intent, 600);
      await told(e.intent, e.total);
      expect(atStripe()).toBe(3300);
      inDashboard(e.intent, 3000);
      await told(e.intent, e.total);

      expect(await shares(e)).toEqual([0, 0, 0]);
      expect(atStripe()).toBe(0);
      const { id } = await imported(first);
      expect(
        await prisma.refundReview.findUnique({ where: { refundId: id } }),
      ).toMatchObject({ decision: "all_refunded", closedById: null });
    });

    it("needs nobody for an Event with one item", async () => {
      const e = await booked(false);
      inDashboard(e.intent, 300);
      await told(e.intent, e.total);
      await pay(e);
      expect(await shares(e)).toEqual([750, null, 75]);
      expect(atStripe()).toBe(825);
    });

    it("refuses an item of another booking, more than the item cost, and other people", async () => {
      const e = await booked();
      const another = await booked();
      const r = inDashboard(e.intent, 1300);
      await told(e.intent, e.total);
      const { id } = await imported(r);
      const line = (lineId: string, as?: string) =>
        assign(id, { for: "line", lineId }, as);

      expect((await line(another.gear)).status).toBe(404);
      expect((await line(e.gear)).body.code).toBe("REFUND_MORE_THAN_ITEM");
      expect((await line(e.hall, token("citizen", "user"))).status).toBe(403);
      expect((await assign(id, { for: "line" })).status).toBe(400);
      expect((await assign(id, { for: "booking", lineId: "x" })).status).toBe(
        400,
      );
      // Still open after all that.
      expect((await line(e.hall)).status).toBe(200);
      expect(
        await prisma.payoutDeduction.count({ where: { refundId: id } }),
      ).toBe(2);
    });

    it("leaves nothing half done when recording it is interrupted", async () => {
      const e = await booked();
      const r = inDashboard(e.intent, 600);
      const down = vi
        .spyOn(prisma, "$transaction")
        .mockRejectedValueOnce(new Error("connection lost"));
      await expect(Outside.importFor(e.intent)).rejects.toThrow();
      down.mockRestore();
      expect(
        await prisma.refund.count({ where: { providerReference: r.id } }),
      ).toBe(0);
      await Outside.importMissed();
      await pay(e);
      expect(atStripe()).toBe(0);
    });

    it("pays right however the refund and the payouts meet", async () => {
      const all = await Promise.all(
        Array.from({ length: 5 }, () => booked(false)),
      );
      for (const e of all) inDashboard(e.intent, 600);
      await Promise.all(
        all.flatMap((e) => [
          pay(e),
          Outside.importFor(e.intent),
          Outside.importFor(e.intent),
        ]),
      );
      await PayoutSvc.settleOpenDeductions(1000);
      for (const e of all) expect(await shares(e)).toEqual([500, null, 50]);
      expect(atStripe()).toBe(550 * all.length);
    });

    describe("made by an admin in FoxPassport (api#939)", () => {
      const refund = (
        e: Booked,
        body: object,
        key = `key-${Math.random()}`,
        as = token("admin"),
      ) =>
        request(app)
          .post(`/api/v1/admin/bookings/${e.booking}/refund`)
          .set("Authorization", as)
          .set("Idempotency-Key", key)
          .send({ reason: "Goodwill", ...body });
      const reject = async (id: string, reason: string) => {
        const res = await request(app)
          .patch(`/api/v1/admin/disputes/${id}/resolve`)
          .set("Authorization", token("admin"))
          .send({ action: "reject", reason });
        expect(res.status).toBe(200);
      };
      const sent = (e: Booked) =>
        bank.refunds
          .filter((r) => r.payment_intent === e.intent)
          .reduce((s, r) => s + r.amount / 100, 0);

      it.each(["before", "after"])(
        "takes a refund of the whole booking off everyone, made %s the payouts",
        async (when) => {
          const e = await booked();
          if (when === "after") await pay(e);
          const res = await refund(e, { amount: 360, for: "booking" });
          expect(res.status).toBe(201);
          expect(res.body.data).toMatchObject({ sent: 360, failed: 0 });
          if (when === "before") await pay(e);

          expect(sent(e)).toBe(360);
          expect(await shares(e)).toEqual([900, 1800, 270]);
          expect(atStripe()).toBe(2970);
          expect(
            await prisma.auditLog.findMany({ where: { targetId: e.booking } }),
          ).toMatchObject([{ action: "refund.booking", outcome: "allowed" }]);
        },
      );

      it("takes a refund of the venue off its owner and the commission", async () => {
        const e = await booked();
        await pay(e);
        const body = { amount: 1200, for: "line", lineId: e.hall };
        expect((await refund(e, body)).status).toBe(201);
        expect(await shares(e)).toEqual([1000, 1000, 200]);

        const more = await refund(e, { ...body, amount: 1200.01 });
        expect(more.body).toMatchObject({
          code: "REFUND_MORE_THAN_LEFT",
          message: expect.stringContaining("1200.00"),
        });
        expect(sent(e)).toBe(1200);
      });

      it("takes it off nobody when FoxPassport bears it", async () => {
        const e = await booked();
        await pay(e);
        const res = await refund(e, { amount: 500, for: "platform" });
        expect(res.status).toBe(201);
        expect(sent(e)).toBe(500);
        expect(await shares(e)).toEqual([1000, 2000, 300]);
      });

      it("takes nothing twice off a Supplier whose item was refunded before", async () => {
        const e = await booked();
        await pay(e);
        const gear = { amount: 1200, for: "line", lineId: e.gear };
        expect((await refund(e, gear)).status).toBe(201);
        expect(await shares(e)).toEqual([0, 2000, 200]);
        // A tenth of the 2,400 that is left.
        await refund(e, { amount: 240, for: "booking" });
        expect(await shares(e)).toEqual([0, 1800, 180]);
        expect(atStripe()).toBe(1980);
      });

      it("never takes off more than was refunded", async () => {
        const e = await booked();
        await pay(e);
        await refund(e, { amount: 1800, for: "platform" });
        await refund(e, { amount: 1800, for: "booking" });
        const kept = (await shares(e)).reduce((s: number, x) => s + x!, 0);
        expect(kept).toBeGreaterThanOrEqual(3300 - 1800);
        expect(sent(e)).toBe(3600);
        const over = await refund(e, { amount: 1, for: "booking" });
        expect(over.body.code).toBe("NOTHING_TO_REFUND");
      });

      it("sends the same request once, and no other with its key", async () => {
        const e = await booked();
        const body = { amount: 360, for: "booking" };
        const all = await Promise.all(
          [1, 2, 3].map(() => refund(e, body, "k")),
        );
        expect(all.map((r) => r.status)).toEqual([201, 201, 201]);
        expect(sent(e)).toBe(360);
        const other = await refund(e, { ...body, amount: 100 }, "k");
        expect(other.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
      });

      it("never refunds more than was paid when several admins refund at once", async () => {
        const e = await booked();
        const all = await Promise.all(
          [1, 2, 3].map(() => refund(e, { amount: 2000, for: "booking" })),
        );
        expect(all.map((r) => r.status).sort()).toEqual([201, 400, 400]);
        expect(sent(e)).toBe(2000);
      });

      it("refuses other people, a wrong item and a bad request", async () => {
        const e = await booked();
        const another = await booked();
        const body = { amount: 100, for: "booking" };
        const status = async (r: ReturnType<typeof refund>) => (await r).status;
        expect(
          await status(refund(e, body, "x", token("citizen", "user"))),
        ).toBe(403);
        expect(
          await status(
            refund(e, { amount: 100, for: "line", lineId: another.hall }),
          ),
        ).toBe(404);
        for (const bad of [
          { amount: 0 },
          { amount: -5 },
          { amount: 1.005 },
          { for: "line" },
          { for: "nobody" },
          { reason: " " },
        ]) {
          expect(await status(refund(e, { ...body, ...bad }))).toBe(400);
        }
        expect(sent(e)).toBe(0);
      });

      it("waits for a refund that failed before", async () => {
        const e = await booked();
        const payment = await prisma.payment.findUniqueOrThrow({
          where: { providerReference: e.intent },
        });
        const failed = await prisma.refund.create({
          data: { paymentId: payment.id, amount: 100, status: "failed" },
        });
        const body = { amount: 100, for: "booking" };
        expect((await refund(e, body)).body.code).toBe("REFUND_FAILED_BEFORE");
        await reject(failed.id, "It is not owed any more");
        expect((await refund(e, body)).status).toBe(201);
      });

      const failedRefund = (e: Booked, amount: number, extra: object = {}) =>
        prisma.payment
          .findUniqueOrThrow({ where: { providerReference: e.intent } })
          .then((p) =>
            prisma.refund.create({
              data: { paymentId: p.id, amount, status: "failed", ...extra },
            }),
          );

      // api#965
      it("takes nothing off anyone for a refund that was rejected", async () => {
        const e = await booked();
        await pay(e);
        const failed = await failedRefund(e, 360, {
          bookingId: e.booking,
          refundFor: "booking",
        });
        await reject(failed.id, "It is not owed any more");
        await sendDueRefunds();
        expect(await shares(e)).toEqual([1000, 2000, 300]);
        expect(
          await prisma.refund.findUniqueOrThrow({ where: { id: failed.id } }),
        ).toMatchObject({
          amount: new Prisma.Decimal(0),
          rejectedAmount: new Prisma.Decimal(360),
        });
        // And all of it can still be refunded.
        const all = await refund(e, { amount: e.total, for: "booking" });
        expect(all.status).toBe(201);
      });

      it.each(["platform", "failed"])(
        "doesn't take every payout back after a dashboard refund, when an earlier one was %s",
        async (earlier) => {
          const e = await booked();
          await pay(e);
          if (earlier === "platform") {
            await refund(e, { amount: 1800, for: "platform" });
          } else {
            await failedRefund(e, 1800, { bookingId: e.booking });
          }
          const r = inDashboard(e.intent, 1800);
          await told(e.intent, e.total);
          expect(await shares(e)).toEqual([1000, 2000, 300]);
          const { id } = await imported(r);
          expect(
            await prisma.refundReview.findUnique({ where: { refundId: id } }),
          ).toMatchObject({ closedAt: null });
        },
      );

      it("counts a dashboard refund an admin had recorded by hand once", async () => {
        const e = await booked();
        await pay(e);
        const { id } = await failedRefund(e, 1200, {
          status: "succeeded",
          assetTransactionId: e.gear,
          clawedBackAt: new Date(),
        });
        const r = inDashboard(e.intent, 1200);
        await told(e.intent, e.total);
        await told(e.intent, e.total);
        expect((await imported(r)).id).toBe(id);
        expect(await shares(e)).toEqual([1000, 2000, 300]);
        // Another of the same amount is another refund.
        const second = inDashboard(e.intent, 1200);
        await told(e.intent, e.total);
        expect((await imported(second)).id).not.toBe(id);
      });

      it("doesn't refund the venue again when the event is cancelled", async () => {
        const e = await booked();
        const body = { amount: 1200, for: "line", lineId: e.hall };
        expect((await refund(e, body)).status).toBe(201);
        await prisma.booking.update({
          where: { id: e.booking },
          data: { status: "confirmed" },
        });
        const { eventId } = await prisma.booking.findUniqueOrThrow({
          where: { id: e.booking },
        });
        const startAt = new Date(Date.now() + 200 * 86_400_000);
        await prisma.event.update({
          where: { id: eventId },
          data: { startAt, endAt: new Date(startAt.getTime() + 3_600_000) },
        }); // not over yet, so it can be
        await EventCheckoutSvc.cancelEvent(eventId, ids.citizen);
        expect(sent(e)).toBeLessThanOrEqual(e.total);
        expect(sent(e)).toBeGreaterThan(1200);
        const ofHall = await prisma.refund.findMany({
          where: {
            OR: [
              { venueTransactionId: e.hall },
              { invoiceItem: { sourceId: e.hall } },
            ],
          },
        });
        expect(
          ofHall.reduce((s, x) => s + x.amount.toNumber(), 0),
        ).toBeLessThanOrEqual(2400);
      });

      it("doesn't retry a venue's refund once the money went back another way", async () => {
        const e = await booked();
        const failed = await failedRefund(e, 2400, {
          venueTransactionId: e.hall,
          refundFor: "line",
        });
        await failedRefund(e, 1000, {
          status: "succeeded",
          venueTransactionId: e.hall,
        });
        expect((await roomLeft(failed)).toNumber()).toBe(1400);
      });

      it("shares two refunds assigned at once like one after the other", async () => {
        const e = await booked();
        await pay(e);
        const rs = [inDashboard(e.intent, 360), inDashboard(e.intent, 360)];
        await told(e.intent, e.total);
        const found = await Promise.all(rs.map(imported));
        const done = await Promise.all(
          found.map((r) => assign(r.id, { for: "booking" })),
        );
        expect(done.map((d) => d.status)).toEqual([200, 200]);
        expect(await shares(e)).toEqual([800, 1600, 240]);
      });

      it("refuses the same key for another item", async () => {
        const e = await booked();
        const body = { amount: 100, for: "line" };
        await refund(e, { ...body, lineId: e.gear }, "same");
        const other = await refund(e, { ...body, lineId: e.hall }, "same");
        expect(other.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
        expect(sent(e)).toBe(100);
      });

      it("closes a pending refund that has nothing to send", async () => {
        const e = await booked();
        const stuck = await prisma.refund.create({
          data: { bookingId: e.booking, amount: 100, status: "pending" },
        });
        await reject(stuck.id, "Already paid in cash");
        expect(
          await prisma.refund.findUnique({ where: { id: stuck.id } }),
        ).toMatchObject({ status: "succeeded" });
        await prisma.refund.delete({ where: { id: stuck.id } });
      });
    });

    it("keeps a sponsorship's fees out of what its owner gives back", async () => {
      const proposal = `proposal-${run}`;
      const intent = `pi_sponsor_${run}`;
      await prisma.invoice.create({
        data: {
          payerId: ids.citizen,
          subtotalAmount: 1000,
          discountedSubtotal: 1000,
          grossAmount: 1000,
          currency: "PHP",
          status: "paid",
          items: {
            create: {
              amount: 1000,
              description: "sponsorship",
              sourceType: "sponsorship",
              sourceId: proposal,
            },
          },
          payments: {
            create: {
              amount: 1000,
              method: "stripe",
              status: "paid",
              providerReference: intent,
            },
          },
        },
      });
      const p = await prisma.payout.create({
        data: {
          providerId: ids.host,
          sourceType: PayoutSourceType.sponsorship,
          sourceId: proposal,
          allocationAmount: 1000,
          platformFeeAmount: 100,
          gatewayFeeAmount: 100,
          payoutAmount: 800,
        },
      });
      await PayoutSvc.fireTransfer(p.id);
      inDashboard(intent, 500);
      await told(intent, 1000);
      expect(await kept(proposal, ids.host)).toBe(400);
    });
  });
});
