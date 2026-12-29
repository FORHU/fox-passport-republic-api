import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { prisma } from "../src/utils/prisma";
import { only } from "./helpers/cleanup";

/**
 * api#984: nobody is paid before 72 hours after the booking ends or the
 * customer confirms it, whichever is later, nor while a problem, a chargeback
 * or a refund of it is open. Real database, Stripe mocked.
 */
const sent = vi.hoisted(() => [] as { amount: number; destination: string }[]);
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = { retrieve: async () => ({}), cancel: vi.fn() };
    transfers = {
      create: async (a: { amount: number; destination: string }) => {
        sent.push(a);
        return { id: `tr_wait_${Math.random()}`, ...a };
      },
      list: async () => ({ data: [] }),
    };
  },
}));

const load = async (path: string) => (await import(path)).default;
const PayoutSvc = await load("../src/modules/payout/payout.service");
const Eligibility = await load(
  "../src/modules/payout/payout-eligibility.repository",
);
const AssetSvc = await load(
  "../src/modules/asset-booking/asset-booking.service",
);
const ServiceSvc = await load(
  "../src/modules/service-booking/service-booking.service",
);
const BookingSvc = await load("../src/modules/booking/booking.service");
const BookingRepo = await load("../src/modules/booking/booking.repository");
const AdminRepo = await load("../src/modules/admin/admin.repository");

const HOUR = 3_600_000;
const ago = (h: number) => new Date(Date.now() - h * HOUR);
const run = Math.random().toString(36).slice(2, 9);
const acct = `acct_wait_${run}`;
let owner = "";
let citizen = "";
let asset = "";
let service = "";
let venue = "";
const events: string[] = [];

beforeAll(async () => {
  const person = async (tag: string, extra: object = {}) =>
    (
      await prisma.user.create({
        data: {
          email: `wait-${tag}-${run}@example.com`,
          password: "pw",
          name: tag,
          ...extra,
        },
      })
    ).id;
  owner = await person("owner", {
    stripeAccountId: acct,
    stripePayoutsEnabled: true,
  });
  citizen = await person("citizen");
  const listing = {
    ownerId: owner,
    name: `Wait ${run}`,
    description: "x",
    price: 1000,
    billingRate: "daily" as const,
  };
  asset = (
    await prisma.asset.create({
      data: { ...listing, category: "led_screens", quantity: 99 },
    })
  ).id;
  service = (
    await prisma.service.create({
      data: { ...listing, category: "photography" },
    })
  ).id;
  venue = (
    await prisma.venue.create({
      data: {
        mayorId: owner,
        name: `Wait venue ${run}`,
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
});
afterAll(async () => {
  const mine = only(owner, citizen);
  await prisma.paymentDispute.deleteMany({
    where: { stripeDisputeId: { startsWith: `dp_${run}` } },
  });
  await prisma.payout.deleteMany({ where: { providerId: mine } });
  const eventId = only(...events);
  await prisma.refund.deleteMany({ where: { booking: { userId: mine } } });
  await prisma.refund.deleteMany({ where: { assetBooking: { userId: mine } } });
  await prisma.refund.deleteMany({
    where: { serviceBooking: { userId: mine } },
  });
  await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
  await prisma.eventAssetTransaction.deleteMany({ where: { eventId } });
  await prisma.eventServiceTransaction.deleteMany({ where: { eventId } });
  await prisma.booking.deleteMany({ where: { userId: mine } });
  await prisma.assetBooking.deleteMany({ where: { userId: mine } });
  await prisma.serviceBooking.deleteMany({ where: { userId: mine } });
  await prisma.event.deleteMany({ where: { id: eventId } });
  await prisma.asset.deleteMany({ where: { id: only(asset) } });
  await prisma.service.deleteMany({ where: { id: only(service) } });
  await prisma.venue.deleteMany({ where: { id: only(venue) } });
  await prisma.user.deleteMany({ where: { id: mine } });
});
beforeEach(() => {
  sent.length = 0;
});

type Times = { start?: Date; end: Date; confirmed?: Date | null };
const mine = () => sent.filter((t) => t.destination === acct);
const amounts = () =>
  mine()
    .map((t) => t.amount)
    .sort((a, b) => a - b);

/** Gear and services: they complete by themselves when they may be paid. */
const items = {
  gear: {
    svc: AssetSvc,
    type: "event_asset_transaction" as const,
    make: ({ start, end, confirmed }: Times) =>
      prisma.assetBooking.create({
        data: {
          assetId: asset,
          userId: citizen,
          startDate: start ?? new Date(end.getTime() - 24 * HOUR),
          endDate: end,
          totalAmount: 1000,
          paymentStatus: "paid",
          status: confirmed ? "active" : "confirmed",
          customerConfirmedAt: confirmed,
        },
      }),
    read: (id: string) =>
      prisma.assetBooking.findUniqueOrThrow({ where: { id } }),
    extend: (id: string, endDate: Date) =>
      prisma.assetBooking.update({ where: { id }, data: { endDate } }),
    refund: (id: string, status: "pending" | "failed" | "succeeded") =>
      prisma.refund.create({
        data: { assetBookingId: id, amount: 200, status },
      }),
    rule: (id: string) => AdminRepo.updateAssetBookingStatus(id, "completed"),
    pay: (id: string) => PayoutSvc.createPayoutsForAssetBooking(id),
  },
  service: {
    svc: ServiceSvc,
    type: "event_service_transaction" as const,
    make: ({ start, end, confirmed }: Times) =>
      prisma.serviceBooking.create({
        data: {
          serviceId: service,
          userId: citizen,
          location: "Baguio",
          scheduledDate: start ?? new Date(end.getTime() - 24 * HOUR),
          endDate: end,
          totalAmount: 1000,
          paymentStatus: "paid",
          status: confirmed ? "active" : "confirmed",
          customerConfirmedAt: confirmed,
        },
      }),
    read: (id: string) =>
      prisma.serviceBooking.findUniqueOrThrow({ where: { id } }),
    extend: (id: string, endDate: Date) =>
      prisma.serviceBooking.update({ where: { id }, data: { endDate } }),
    refund: (id: string, status: "pending" | "failed" | "succeeded") =>
      prisma.refund.create({
        data: { serviceBookingId: id, amount: 200, status },
      }),
    rule: (id: string) => AdminRepo.updateServiceBookingStatus(id, "completed"),
    pay: (id: string) => PayoutSvc.createPayoutsForServiceBooking(id),
  },
};
const sweepItems = async () => {
  await AssetSvc.completeOver(new Date(), 500);
  await ServiceSvc.completeOver(new Date(), 500);
};

describe.each(["gear", "service"] as const)("%s bookings", (kind) => {
  const k = items[kind];
  it.each([
    [
      "confirmed early, ended 71 h ago",
      { end: ago(71), confirmed: ago(90) },
      false,
    ],
    [
      "confirmed early, ended 73 h ago",
      { end: ago(73), confirmed: ago(90) },
      true,
    ],
    [
      "confirmed as it ended, 71 h ago",
      { end: ago(71), confirmed: ago(71) },
      false,
    ],
    [
      "confirmed as it ended, 73 h ago",
      { end: ago(73), confirmed: ago(73) },
      true,
    ],
    ["confirmed late, 71 h ago", { end: ago(200), confirmed: ago(71) }, false],
    ["confirmed late, 73 h ago", { end: ago(200), confirmed: ago(73) }, true],
    ["never confirmed, ended 71 h ago", { end: ago(71) }, false],
    ["never confirmed, ended 73 h ago", { end: ago(73) }, true],
    [
      "ten days long, confirmed on day 1",
      { start: ago(216), end: ago(-24), confirmed: ago(200) },
      false,
    ],
  ] as [string, Times, boolean][])("%s: paid %#", async (_, times, pays) => {
    const { id } = await k.make(times);
    await sweepItems();
    expect((await k.read(id)).status === "completed").toBe(pays);
    expect(amounts()).toEqual(pays ? [100000] : []);
  });

  it("isn't completed sooner by its owner, who starting it doesn't confirm it", async () => {
    const { id } = await k.make({ end: ago(1) });
    await k.svc.updateStatus(id, "active", owner);
    expect((await k.read(id)).customerConfirmedAt).toBeNull();
    await expect(k.svc.updateStatus(id, "completed", owner)).rejects.toThrow(
      /72 hours/,
    );
    expect((await k.read(id)).status).toBe("active");
  });

  it("records when the customer confirms it", async () => {
    const { id } = await k.make({ end: ago(1) });
    await k.svc.confirmArrival(id, citizen);
    const at = (await k.read(id)).customerConfirmedAt!;
    expect(Date.now() - at.getTime()).toBeLessThan(60_000);
    const other = await k.make({ end: ago(1) });
    await k.svc.updateStatus(other.id, "active", citizen);
    expect((await k.read(other.id)).customerConfirmedAt).not.toBeNull();
  });

  it("can still be reported in the protection period, and then isn't paid", async () => {
    const { id } = await k.make({ end: ago(71), confirmed: ago(80) });
    await k.svc.dispute(id, citizen, "It was broken");
    await k.extend(id, ago(100));
    await sweepItems();
    expect((await k.read(id)).status).toBe("disputed");
    expect(amounts()).toEqual([]);
    // Ruled for the owner: paid, as the time is over.
    await k.rule(id);
    await k.pay(id);
    expect(amounts()).toEqual([100000]);
  });

  it("a dispute ruled early still waits for the time", async () => {
    const { id } = await k.make({ end: ago(10), confirmed: ago(20) });
    await k.svc.dispute(id, citizen, "x");
    await k.rule(id);
    await k.pay(id);
    expect(amounts()).toEqual([]);
    const p = await prisma.payout.findFirstOrThrow({ where: { sourceId: id } });
    expect(p.status).toBe("pending");
    expect(p.eligibleAt!.getTime()).toBe(
      (await k.read(id)).endDate!.getTime() + 72 * HOUR,
    );
  });

  it("one extended while it is being completed isn't paid", async () => {
    const { id } = await k.make({ end: ago(73) });
    const repo = await load(
      kind === "gear"
        ? "../src/modules/asset-booking/asset-booking.repository"
        : "../src/modules/service-booking/service-booking.repository",
    );
    const find = vi
      .spyOn(repo, "findDueToComplete")
      .mockImplementation(async () => {
        await k.extend(id, ago(-48));
        return [{ id }];
      });
    expect(await k.svc.completeOver()).toBe(0);
    find.mockRestore();
    expect((await k.read(id)).status).toBe("confirmed");
    expect(amounts()).toEqual([]);
  });

  it("is paid once by sweeps running together", async () => {
    await k.make({ end: ago(100) });
    await Promise.all([sweepItems(), sweepItems(), sweepItems()]);
    await PayoutSvc.finishSends(500);
    expect(amounts()).toEqual([100000]);
  });

  it("a cancelled one is never paid", async () => {
    const { id } = await k.make({ end: ago(100) });
    await (
      kind === "gear"
        ? prisma.assetBooking
        : (prisma.serviceBooking as never as typeof prisma.assetBooking)
    ).update({
      where: { id },
      data: { status: "cancelled" },
    });
    await sweepItems();
    await k.pay(id);
    expect(amounts()).toEqual([]);
  });

  it.each(["pending", "failed"] as const)(
    "waits while a refund of it is %s",
    async (status) => {
      const { id } = await k.make({ end: ago(100) });
      const refund = await k.refund(id, status);
      await sweepItems();
      expect(amounts()).toEqual([]);
      const src = { sourceType: k.type, sourceId: id };
      expect((await Eligibility.of(src)).delay).toBe("refund_pending");
      await prisma.refund.update({
        where: { id: refund.id },
        data: { status: "succeeded" },
      });
      expect((await Eligibility.of(src)).delay).toBeNull();
    },
  );

  it("waits while the customer's bank disputes the payment", async () => {
    const { id } = await k.make({ end: ago(100) });
    const data = {
      stripeChargeId: `ch_${run}`,
      paymentIntentId: `pi_${kind}_${run}`,
      amount: 1000,
      currency: "php",
      reason: "fraudulent",
      status: "needs_response",
    };
    await (
      kind === "gear"
        ? prisma.assetBooking
        : (prisma.serviceBooking as never as typeof prisma.assetBooking)
    ).update({
      where: { id },
      data: { stripePaymentId: data.paymentIntentId },
    });
    const dispute = await prisma.paymentDispute.create({
      data: { ...data, stripeDisputeId: `dp_${run}_${kind}` },
    });
    await sweepItems();
    expect(amounts()).toEqual([]);
    const p = await prisma.payout.findFirstOrThrow({ where: { sourceId: id } });
    await expect(
      PayoutSvc.retryPayout(p.id, { userId: owner, email: "a@example.com" }),
    ).rejects.toThrow(/payment disputed/);
    await prisma.paymentDispute.update({
      where: { id: dispute.id },
      data: { status: "won" },
    });
    await PayoutSvc.fireTransfer(p.id);
    expect(amounts()).toEqual([100000]);
  });

  it("tells its owner when it is paid, and why it waits", async () => {
    const { id } = await k.make({ end: ago(-5), confirmed: ago(3) });
    const find = async () =>
      (await PayoutSvc.getUpcomingForProvider(owner)).find(
        (u: { bookingId: string }) => u.bookingId === id,
      );
    expect(await find()).toMatchObject({ delayReason: "booking_not_over" });
    await k.extend(id, ago(5));
    const row = await find();
    expect(row).toMatchObject({ delayReason: "protection_period" });
    expect(row.eligibleAt.getTime()).toBe(
      // Confirmed after it ended, so from then.
      (await k.read(id)).customerConfirmedAt!.getTime() + 72 * HOUR,
    );
    expect((await PayoutSvc.getUpcomingForProvider(citizen)).length).toBe(0);
  });
});

describe("services with several sessions", () => {
  it.each([
    [71, false],
    [73, true],
  ])("last session over %i h ago: paid %s", async (h, pays) => {
    const { id } = await items.service.make({ start: ago(400), end: ago(300) });
    await prisma.serviceBookingSession.createMany({
      data: [
        { bookingId: id, position: 0, startAt: ago(400), endAt: ago(396) },
        { bookingId: id, position: 1, startAt: ago(h + 4), endAt: ago(h) },
      ],
    });
    await sweepItems();
    expect(amounts()).toEqual(pays ? [100000] : []);
  });
});

/** Events, venues and packages: check-in completes them, often before the end. */
describe("event, venue and package bookings", () => {
  const make = async ({ end, confirmed }: Times, lines = true) => {
    const start = new Date(end.getTime() - 48 * HOUR);
    const event = await prisma.event.create({
      data: {
        clientId: citizen,
        organizerId: owner,
        name: `Wait ${run}`,
        description: "x",
        eventCategory: "corporate",
        startAt: start,
        endAt: end,
        guestCount: 1,
        totalAmount: 1000,
        hostMarkupAmount: 1000,
        commissionPct: 0,
      },
    });
    events.push(event.id);
    const { id } = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: citizen,
        guestCount: 1,
        totalAmount: 1000,
        status: confirmed ? "active" : "confirmed",
        customerConfirmedAt: confirmed,
        startAt: start,
        endAt: end,
      },
    });
    const line = {
      eventId: event.id,
      bookingId: id,
      providerId: owner,
      status: "approved" as const,
    };
    if (lines) {
      await prisma.eventVenueTransaction.create({
        data: { ...line, venueId: venue, agreedPrice: 300 },
      });
      await prisma.eventAssetTransaction.create({
        data: { ...line, assetId: asset, agreedPrice: 200 },
      });
      await prisma.eventServiceTransaction.create({
        data: { ...line, serviceId: service, agreedPrice: 100 },
      });
    }
    return id;
  };
  const complete = async (id: string) => {
    expect(await BookingRepo.checkIn(id)).toBe(true);
    await PayoutSvc.createPayoutsForEventBooking(id);
  };
  const rows = async (id: string) => {
    const of = { where: { bookingId: id }, select: { id: true } };
    const ids = [
      id,
      ...(await prisma.eventVenueTransaction.findMany(of)).map((l) => l.id),
      ...(await prisma.eventAssetTransaction.findMany(of)).map((l) => l.id),
      ...(await prisma.eventServiceTransaction.findMany(of)).map((l) => l.id),
    ];
    return prisma.payout.findMany({ where: { sourceId: { in: ids } } });
  };
  /** As if the payouts had waited long enough to be tried again. */
  const sweep = async (id: string) => {
    for (const p of await rows(id)) {
      await prisma.$executeRaw`UPDATE payouts SET "updatedAt" = ${ago(1)} WHERE id = ${p.id}`;
    }
    await PayoutSvc.finishSends(500);
  };
  const moveEnd = async (id: string, endAt: Date) => {
    await prisma.booking.update({ where: { id }, data: { endAt } });
  };

  it("checked in on day 1: recorded for everyone, sent to nobody", async () => {
    const id = await make({ end: ago(-24) });
    await complete(id);
    const all = await rows(id);
    expect(all.length).toBeGreaterThanOrEqual(3);
    const { endAt } = await prisma.booking.findUniqueOrThrow({ where: { id } });
    for (const p of all) {
      expect(p.status).toBe("pending");
      expect(p.eligibleAt!.getTime()).toBe(endAt.getTime() + 72 * HOUR);
    }
    await sweep(id);
    expect(amounts()).toEqual([]);
  });

  it("is sent once the period is over, once each, by sweeps together", async () => {
    const id = await make({ end: ago(71) });
    await complete(id);
    expect(amounts()).toEqual([]);
    await moveEnd(id, ago(73));
    const all = await rows(id);
    await prisma.payout.updateMany({
      where: { id: { in: all.map((p) => p.id) } },
      data: { eligibleAt: ago(1) },
    });
    await Promise.all([sweep(id), sweep(id)]);
    await sweep(id);
    expect(mine()).toHaveLength(all.length);
    expect((await rows(id)).every((p) => p.status === "paid")).toBe(true);
  });

  it("extended after it was completed: the old date doesn't pay it", async () => {
    const id = await make({ end: ago(71) });
    await complete(id);
    await prisma.payout.updateMany({
      where: { id: { in: (await rows(id)).map((p) => p.id) } },
      data: { eligibleAt: ago(1) }, // the old date has come
    });
    await moveEnd(id, ago(-24));
    await sweep(id);
    expect(amounts()).toEqual([]);
    const { endAt } = await prisma.booking.findUniqueOrThrow({ where: { id } });
    for (const p of await rows(id)) {
      expect(p.eligibleAt!.getTime()).toBe(endAt.getTime() + 72 * HOUR);
    }
  });

  it("counts from a confirmation after the end", async () => {
    const id = await make({ end: ago(100) });
    await BookingSvc.confirmArrival(id, citizen);
    await complete(id);
    expect(amounts()).toEqual([]);
    const { customerConfirmedAt } = await prisma.booking.findUniqueOrThrow({
      where: { id },
    });
    expect((await rows(id))[0].eligibleAt!.getTime()).toBe(
      customerConfirmedAt!.getTime() + 72 * HOUR,
    );
  });

  it("cancelled while it waits: nobody is paid", async () => {
    const id = await make({ end: ago(100) });
    await prisma.booking.update({
      where: { id },
      data: { status: "cancelled" },
    });
    await PayoutSvc.createPayoutsForEventBooking(id);
    expect(amounts()).toEqual([]);
  });

  it("an open refund of one line holds that line and the shared part only", async () => {
    const id = await make({ end: ago(100) });
    const line = await prisma.eventAssetTransaction.findFirstOrThrow({
      where: { bookingId: id },
    });
    await prisma.refund.create({
      data: {
        bookingId: id,
        assetTransactionId: line.id,
        amount: 50,
        status: "pending",
      },
    });
    await complete(id);
    for (const p of await rows(id)) {
      const waits = p.sourceId === line.id || p.sourceId === id;
      expect(p.status).toBe(waits ? "pending" : "paid");
    }
  });

  it("an admin can't send it early, and a released hold doesn't either", async () => {
    const id = await make({ end: ago(10) }, false);
    await complete(id);
    const [p] = await rows(id);
    await expect(
      PayoutSvc.retryPayout(p.id, { userId: owner, email: "a@example.com" }),
    ).rejects.toThrow(/protection period/);
    await PayoutSvc.sendWaiting([id]);
    expect(amounts()).toEqual([]);
    const mineList = await PayoutSvc.getPayoutsForProvider(owner, 1, 100);
    expect(
      mineList.payouts.find((x: { id: string }) => x.id === p.id),
    ).toMatchObject({ delayReason: "protection_period" });
  });
});
