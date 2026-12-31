import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/utils/prisma";
import { only } from "./helpers/cleanup";

/**
 * The report of what the payout rule would pay for past bookings, and the tool
 * that settles only the approved ones (api#984, D14). Real database, Stripe
 * mocked.
 */
const sent = vi.hoisted(() => [] as { amount: number; destination: string }[]);
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { retrieve: async () => ({}), cancel: vi.fn() };
    transfers = {
      create: async (a: { amount: number; destination: string }) => {
        sent.push(a);
        return { id: `tr_hist_${Math.random()}`, ...a };
      },
      list: async () => ({ data: [] }),
    };
  },
}));

import { checkTarget } from "../tools/historical-payout-target";
import {
  assertLogin,
  reportHistoricalPayouts,
  type HistoricalBooking,
} from "../tools/report-historical-payouts";
import {
  assertTestKey,
  settleApproved,
} from "../tools/settle-approved-bookings";

const HOUR = 3_600_000;
const ago = (h: number) => new Date(Date.now() - h * HOUR);
const run = Math.random().toString(36).slice(2, 9);
const acct = (who: string) => `acct_${who}_${run}`;
const paidTo = (who: string) =>
  sent.filter((t) => t.destination === acct(who)).map((t) => t.amount);
let owner = "";
let investor = "";
let citizen = "";
let asset = "";
let venue = "";
let eventId = "";
let eventBooking = "";

const gear = async (hoursAgo: number, paid = true, extra: object = {}) => {
  const { id } = await prisma.assetBooking.create({
    data: {
      assetId: asset,
      userId: citizen,
      startDate: ago(hoursAgo + 24),
      endDate: ago(hoursAgo),
      totalAmount: 1000,
      paymentStatus: "paid",
      status: "confirmed",
      ...extra,
    },
  });
  if (paid) {
    await prisma.payment.create({
      data: {
        assetBookingId: id,
        amount: 1000,
        method: "stripe",
        status: "paid",
      },
    });
  }
  return id;
};
const report = async () => {
  const all = await reportHistoricalPayouts();
  const find = (id: string) => all.bookings.find((b) => b.bookingId === id)!;
  return { ...all, find };
};
const copy = (b: HistoricalBooking) =>
  JSON.parse(JSON.stringify(b)) as HistoricalBooking;

beforeAll(async () => {
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_mock");
  const person = async (tag: string, payable = true) =>
    (
      await prisma.user.create({
        data: {
          email: `hist-${tag}-${run}@example.com`,
          password: "pw",
          name: tag,
          stripeAccountId: payable ? acct(tag) : null,
          stripePayoutsEnabled: payable,
        },
      })
    ).id;
  owner = await person("owner");
  investor = await person("investor");
  citizen = await person("citizen", false);
  asset = (
    await prisma.asset.create({
      data: {
        ownerId: owner,
        name: `Hist ${run}`,
        description: "x",
        price: 1000,
        billingRate: "daily",
        category: "led_screens",
        quantity: 99,
      },
    })
  ).id;
  venue = (
    await prisma.venue.create({
      data: {
        mayorId: owner,
        name: `Hist venue ${run}`,
        description: "x",
        address: "Session Road",
        city: "Baguio",
        country: "PH",
        category: "hall",
        billingRate: "daily",
        capacity: 100,
        price: 1000,
      },
    })
  ).id;
  await prisma.partnerInvestment.create({
    data: {
      partnerId: investor,
      type: "venue_equity",
      title: `Hist ${run}`,
      description: "x",
      monetaryValue: 5000,
      targetVenueId: venue,
      status: "active",
      revenueSharePercent: 25,
      ownerAcceptedAt: ago(5000),
    },
  });
  const times = { startAt: ago(248), endAt: ago(200) };
  eventId = (
    await prisma.event.create({
      data: {
        ...times,
        clientId: citizen,
        organizerId: owner,
        name: `Hist ${run}`,
        description: "x",
        eventCategory: "corporate",
        guestCount: 1,
        totalAmount: 1000,
        hostMarkupAmount: 0,
        commissionPct: 0,
        reviewFlaggedAt: ago(100),
      },
    })
  ).id;
  eventBooking = (
    await prisma.booking.create({
      data: {
        ...times,
        eventId,
        userId: citizen,
        guestCount: 1,
        totalAmount: 1000,
        status: "confirmed",
      },
    })
  ).id;
  const line = await prisma.eventVenueTransaction.create({
    data: {
      eventId,
      bookingId: eventBooking,
      providerId: owner,
      venueId: venue,
      agreedPrice: 800,
      status: "approved",
    },
  });
  const invoice = await prisma.invoice.create({
    data: {
      payerId: citizen,
      subtotalAmount: 1000,
      discountedSubtotal: 1000,
      grossAmount: 1000,
      status: "paid",
      items: {
        create: {
          sourceType: "event_venue_transaction",
          sourceId: line.id,
          description: "Venue",
          amount: 1000,
        },
      },
    },
  });
  await prisma.payment.create({
    data: {
      invoiceId: invoice.id,
      amount: 1000,
      method: "stripe",
      status: "paid",
    },
  });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  const mine = only(owner, investor, citizen);
  await prisma.payout.deleteMany({ where: { providerId: mine } });
  await prisma.bookingProblem.deleteMany({
    where: { booking: { userId: citizen } },
  });
  const gearOf = { assetBooking: { userId: only(citizen) } };
  await prisma.refund.deleteMany({ where: gearOf });
  await prisma.payment.deleteMany({
    where: { OR: [gearOf, { invoice: { payerId: only(citizen) } }] },
  });
  await prisma.invoice.deleteMany({ where: { payerId: only(citizen) } });
  await prisma.eventVenueTransaction.deleteMany({
    where: { eventId: only(eventId) },
  });
  await prisma.booking.deleteMany({ where: { userId: only(citizen) } });
  await prisma.assetBooking.deleteMany({ where: { userId: only(citizen) } });
  await prisma.event.deleteMany({ where: { id: only(eventId) } });
  await prisma.partnerInvestment.deleteMany({
    where: { partnerId: only(investor) },
  });
  await prisma.asset.deleteMany({ where: { id: only(asset) } });
  await prisma.venue.deleteMany({ where: { id: only(venue) } });
  await prisma.user.deleteMany({ where: { id: mine } });
});

describe("the report", () => {
  it("lists what is due, to whom, investors included, and changes nothing", async () => {
    const id = await gear(100);
    const recent = await gear(70);
    const before = await prisma.payout.count();
    const { find, summary } = await report();
    expect(find(id)).toMatchObject({
      kind: "asset",
      received: "1000.00",
      total: "1000.00",
      waitsFor: null,
      flags: [],
      payees: [{ providerId: owner, amount: "1000.00" }],
    });
    expect(find(recent)).toBeUndefined();
    const event = find(eventBooking);
    expect(event).toMatchObject({ total: "800.00", waitsFor: null, flags: [] });
    expect(
      Object.fromEntries(event.payees.map((p) => [p.providerId, p.amount])),
    ).toEqual({ [owner]: "600.00", [investor]: "200.00" });
    expect(summary.dueNowByProvider[`${investor} PHP`]).toBe("200.00");
    expect(await prisma.payout.count()).toBe(before);
    expect(sent).toEqual([]);
    expect(
      (await prisma.assetBooking.findUniqueOrThrow({ where: { id } })).status,
    ).toBe("confirmed");
  });

  it("flags what a person has to look at", async () => {
    const unpaid = await gear(100, false);
    const refunded = await gear(100);
    await prisma.refund.create({
      data: { assetBookingId: refunded, amount: 300, status: "succeeded" },
    });
    const pending = await gear(100);
    await prisma.refund.create({
      data: { assetBookingId: pending, amount: 300, status: "pending" },
    });
    const { find } = await report();
    expect(find(unpaid).flags).toEqual([
      "NO_PAYMENT_FOUND",
      "PAYS_MORE_THAN_RECEIVED",
    ]);
    expect(find(refunded).flags).toEqual([
      "REFUNDED",
      "PAYS_MORE_THAN_RECEIVED",
    ]);
    expect(find(pending).waitsFor).toBe("refund_pending");
  });
});

describe("the history", () => {
  const cancelled = { status: "cancelled" as const };
  const completed = { status: "completed" as const };
  const refund = (assetBookingId: string, amount: number) =>
    prisma.refund.create({
      data: { assetBookingId, amount, status: "succeeded" },
    });

  it("counts what was paid, refunded, cancelled and settled", async () => {
    const before = (await report()).history;
    await gear(1);
    await refund(await gear(1, true, cancelled), 1000);
    await refund(await gear(1, true, cancelled), 400);
    const settled = await gear(100, true, completed);
    await prisma.payout.create({
      data: {
        providerId: owner,
        sourceType: "event_asset_transaction",
        sourceId: settled,
        allocationAmount: 900,
        payoutAmount: 900,
        status: "paid",
      },
    });
    const { history } = await report();
    const more = (
      key:
        | "paidBookings"
        | "settled"
        | "fullyRefunded"
        | "partlyRefunded"
        | "cancelledAfterPaying",
    ) => history[key].asset - before[key].asset;
    expect(more("paidBookings")).toBe(4);
    expect(more("settled")).toBe(1);
    expect(more("fullyRefunded")).toBe(1);
    expect(more("partlyRefunded")).toBe(1);
    expect(more("cancelledAfterPaying")).toBe(2);
    expect(
      Number(history.receivedByCurrency.PHP) -
        Number(before.receivedByCurrency.PHP),
    ).toBe(4000);
    // The event is paid for through a line of its invoice.
    expect(history.paidBookings.event).toBeGreaterThan(0);
    expect(history.discrepancies.bookingWithoutPayment).not.toContain(
      eventBooking,
    );
  });

  it("lists disputes, possible duplicates and records that don't add up", async () => {
    const unpaid = await gear(100, false);
    const keptMoney = await gear(1, true, cancelled);
    const forgotten = await gear(100, true, completed);
    const over = await gear(100, true, cancelled);
    await refund(over, 1200);
    const disputed = await gear(100, true, { status: "disputed" });
    const chargedBack = await gear(100);
    const { id: paymentId } = await prisma.payment.findFirstOrThrow({
      where: { assetBookingId: chargedBack },
    });
    const { id: chargeback } = await prisma.paymentDispute.create({
      data: {
        stripeDisputeId: `dp_${run}`,
        stripeChargeId: `ch_${run}`,
        paymentId,
        amount: 1000,
        currency: "php",
        reason: "fraudulent",
        status: "needs_response",
      },
    });
    const { id: stray } = await prisma.payment.create({
      data: { amount: 5, method: "stripe", status: "paid" },
    });
    const twice = await gear(100, true, completed);
    const payout = (sourceId: string, payoutAmount: number) =>
      prisma.payout.create({
        data: {
          providerId: owner,
          sourceType: "event_asset_transaction",
          sourceId,
          allocationAmount: payoutAmount,
          payoutAmount,
          status: "paid",
          providerReference: `tr_same_${run}`,
        },
      });
    const a = await payout(twice, 1500);
    const c = await payout(chargedBack, 1);

    const { history, find } = await report();
    const { discrepancies: d, possibleDuplicatePayouts: dup } = history;
    expect(d.bookingWithoutPayment).toContain(unpaid);
    expect(d.cancelledButMoneyKept).toContain(keptMoney);
    expect(d.completedWithoutPayout).toContain(forgotten);
    expect(d.completedWithoutPayout).not.toContain(twice);
    expect(d.refundedMoreThanReceived).toContain(over);
    expect(d.paymentWithoutBooking).toContain(stray);
    expect(history.openDisputes).toEqual(
      expect.arrayContaining([disputed, chargedBack]),
    );
    expect(find(chargedBack).waitsFor).toBe("payment_disputed");
    expect(dup.bookingPaidOutMoreThanKept).toContain(twice);
    expect(dup.sameTransferOnTwoPayouts).toEqual(
      expect.arrayContaining([a.id, c.id]),
    );
    await prisma.paymentDispute.delete({ where: { id: chargeback } });
    await prisma.payment.delete({ where: { id: stray } });
  });

  it("keeps what is confirmed apart from what needs a person", async () => {
    const before = (await report()).summary;
    await gear(100);
    await gear(100, false);
    const { summary } = await report();
    expect(summary.confirmed.bookings - before.confirmed.bookings).toBe(1);
    expect(
      summary.needsInvestigation.bookings - before.needsInvestigation.bookings,
    ).toBe(1);
    expect(
      Number(summary.exposureByCurrency.PHP) -
        Number(before.exposureByCurrency.PHP),
    ).toBe(2000);
  });
});

describe("event bookings", () => {
  it("wait for the admin review flag, and older ones are matched by their own Stripe id", async () => {
    await prisma.event.update({
      where: { id: eventId },
      data: { reviewFlaggedAt: null },
    });
    expect((await report()).find(eventBooking).waitsFor).toBe(
      "not_flagged_for_review",
    );
    await prisma.event.update({
      where: { id: eventId },
      data: { reviewFlaggedAt: ago(100) },
    });

    const own = `pi_own_${run}`;
    const id = await gear(100, false, { stripePaymentId: own });
    expect((await report()).find(id).flags).toContain("NO_PAYMENT_FOUND");
    const { id: old } = await prisma.payment.create({
      data: {
        amount: 1000,
        method: "stripe",
        status: "paid",
        providerReference: own,
      },
    });
    expect((await report()).find(id)).toMatchObject({
      received: "1000.00",
      flags: [],
    });
    await prisma.payment.delete({ where: { id: old } });
  });
});

describe("settling the approved ones", () => {
  it("pays each once, only those, and only as they were approved", async () => {
    const [ok, unlisted, changed, unpaid, disputed] = [
      await gear(100),
      await gear(100),
      await gear(100),
      await gear(100, false),
      await gear(100),
    ];
    const { find } = await report();
    const list = [ok, changed, unpaid, disputed, eventBooking].map((id) =>
      copy(find(id)),
    );
    list.push(copy(list[0]));
    await prisma.assetBooking.update({
      where: { id: changed },
      data: { totalAmount: 1500 },
    });
    await prisma.assetBooking.update({
      where: { id: disputed },
      data: { status: "disputed" },
    });

    const checked = await settleApproved(list, false);
    expect(sent).toEqual([]);
    expect(checked.map((r) => r.result)).toEqual([
      "ready",
      "skipped",
      "skipped",
      "skipped",
      "ready",
      "skipped",
    ]);

    const done = await settleApproved(list, true);
    expect(done).toEqual([
      { bookingId: ok, result: "paid" },
      {
        bookingId: changed,
        result: "skipped",
        why: "its amounts changed since the report",
      },
      {
        bookingId: unpaid,
        result: "skipped",
        why: "NO_PAYMENT_FOUND, PAYS_MORE_THAN_RECEIVED",
      },
      { bookingId: disputed, result: "skipped", why: "not due any more" },
      { bookingId: eventBooking, result: "paid" },
      { bookingId: ok, result: "skipped", why: "not due any more" },
    ]);
    expect(paidTo("owner").sort()).toEqual([100000, 60000]);
    expect(paidTo("investor")).toEqual([20000]);
    expect(
      (await prisma.assetBooking.findUniqueOrThrow({ where: { id: unlisted } }))
        .status,
    ).toBe("confirmed");

    // Run again with the same list: nobody is paid twice.
    expect(
      (await settleApproved(list, true)).every((r) => r.result === "skipped"),
    ).toBe(true);
    expect(sent).toHaveLength(3);
  });
});

describe("what the tools refuse", () => {
  it("another database, and any Stripe key that isn't a test one", () => {
    const url = "postgresql://u:p@db.example.com:5432/live";
    expect(() => checkTarget([], url)).toThrow(/Refusing/);
    expect(() =>
      checkTarget(["--expect-host=db.example.com:5432"], url),
    ).toThrow(/Refusing/);
    expect(
      checkTarget(
        ["--expect-host=db.example.com:5432", "--expect-db=live"],
        url,
      ),
    ).toEqual({ host: "db.example.com:5432", database: "live" });
    for (const key of ["sk_live_x", "rk_live_x", "", undefined]) {
      vi.stubEnv("STRIPE_SECRET_KEY", key);
      expect(() => assertTestKey()).toThrow(/test key/);
    }
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_mock");
  });

  it("a login that can write, on a database that isn't local", () => {
    expect(() => assertLogin("db.example.com", true)).toThrow(/can write/);
    expect(() => assertLogin("db.example.com", false)).not.toThrow();
    expect(() => assertLogin("localhost", true)).not.toThrow();
  });

  it("the report runs on a connection that can't write", () => {
    const { hostname, port, pathname } = new URL(process.env.DATABASE_URL!);
    const out = execFileSync(
      process.execPath,
      [
        "node_modules/tsx/dist/cli.mjs",
        "tools/report-historical-payouts.ts",
        `--expect-host=${hostname}${port ? `:${port}` : ""}`,
        `--expect-db=${pathname.slice(1)}`,
        "--json",
      ],
      { encoding: "utf8", env: process.env, maxBuffer: 1e8 },
    );
    const json = JSON.parse(out.slice(out.indexOf("{\n")));
    expect(json.target.database).toBe(pathname.slice(1));
    expect(Array.isArray(json.bookings)).toBe(true);
  }, 60_000);
});
