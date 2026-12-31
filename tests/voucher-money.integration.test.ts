import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/utils/prisma";

/**
 * A voucher on a gear, service or venue booking: the customer pays what the
 * preview said, the fee is worked out after the discount, and whoever funds
 * the voucher bears it. One that can be used once is used once.
 */
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const AssetBookingSvc = (
  await import("../src/modules/asset-booking/asset-booking.service")
).default;
const ServiceBookingSvc = (
  await import("../src/modules/service-booking/service-booking.service")
).default;
const BookingSvc = (await import("../src/modules/booking/booking.service"))
  .default;
const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;

const run = Math.random().toString(36).slice(2, 8);
const DAY = 86_400_000;
const PRICE = 333.33;
type Kind = "asset" | "service" | "venue";
const KINDS: Kind[] = ["asset", "service", "venue"];
let citizen = "";
let supplier = "";
let gear = "";
let extra = "";
let service = "";
let venue = "";
let policy: string | null = null;
let day = 500;
let n = 0;

const cents = (v: { toString(): string }) => Math.round(Number(v) * 100);

async function voucher(opts: {
  own?: Kind;
  type?: "percentage" | "fixed";
  value?: number;
  perUserLimit?: number;
}) {
  const id = { asset: gear, service, venue };
  await prisma.promotion.create({
    data: {
      name: `Money ${run} ${++n}`,
      discountType: opts.type ?? "percentage",
      discountValue: opts.value ?? 15,
      perUserLimit: opts.perUserLimit,
      ...(opts.own && {
        providerId: supplier,
        [`${opts.own}Id`]: id[opts.own],
      }),
      vouchers: { create: { code: `MONEY-${run}-${n}`.toUpperCase() } },
    },
  });
  return `MONEY-${run}-${n}`.toUpperCase();
}

/** Previews, books at that price, and reads what was stored. */
async function buy(kind: Kind, voucherCode: string) {
  const start = new Date(Date.now() + DAY * (day += 5));
  const startDate = start.toISOString();
  const endDate = new Date(start.getTime() + DAY / 4).toISOString();
  const base = { userId: citizen, voucherCode };
  if (kind === "venue") {
    const at = { ...base, venueId: venue, startDate, endDate, guestCount: 10 };
    const quote = await BookingSvc.previewVenuePrice(at as never);
    const { id } = (await BookingSvc.createBooking({
      ...at,
      quotedTotal: quote.totalAmount,
    })) as { id: string };
    const b = await prisma.booking.findUniqueOrThrow({
      where: { id },
      include: { event: true },
    });
    const due = async () => {
      const { dues } = await PayoutSvc.duesForBookings([id]);
      return dues
        .filter((d) => d.sourceType === "event_venue_transaction")
        .reduce((sum, d) => sum + cents(d.amount), 0);
    };
    return {
      id,
      quote,
      total: cents(b.totalAmount),
      fee: cents(b.event.platformFeeAmount),
      discount: cents(b.event.discountAmount),
      due,
    };
  }
  const svc = kind === "asset" ? AssetBookingSvc : ServiceBookingSvc;
  const at =
    kind === "asset"
      ? { ...base, assetId: gear, startDate, endDate, quantity: 1 }
      : { ...base, serviceId: service, scheduledDate: startDate, endDate };
  const quote = await svc.previewPrice(at as never);
  const b = await svc.create({
    ...at,
    fulfillmentType: "pickup",
    location: "Manila",
    quotedTotal: quote.totalAmount,
  } as never);
  return {
    id: b.id,
    quote,
    total: cents(b.totalAmount),
    fee: cents(b.platformFeeAmount),
    discount: cents(b.discountAmount),
    due: async () => cents((await PayoutSvc.itemDue(kind, b.id))!.amount),
  };
}

beforeAll(async () => {
  const person = async (tag: string) =>
    (
      await prisma.user.create({
        data: {
          email: `money_${tag}_${run}@test.com`,
          password: "pw",
          name: tag,
          isEmailVerified: true,
        },
      })
    ).id;
  citizen = await person("citizen");
  supplier = await person("supplier");
  const listing = {
    description: "x",
    price: PRICE,
    billingRate: "one_time" as const,
    status: "available" as const,
  };
  const asset = (name: string) =>
    prisma.asset.create({
      data: {
        ...listing,
        ownerId: supplier,
        category: `money${run}`,
        name: `${name} ${run}`,
        quantity: 5,
      },
    });
  gear = (await asset("Gear")).id;
  extra = (await asset("Extra")).id;
  service = (
    await prisma.service.create({
      data: {
        ...listing,
        ownerId: supplier,
        category: "catering",
        name: `Service ${run}`,
      },
    })
  ).id;
  venue = (
    await prisma.venue.create({
      data: {
        ...listing,
        mayorId: supplier,
        category: "function_hall",
        name: `Hall ${run}`,
        capacity: 50,
        address: "1 Test St",
        city: "Manila",
        country: "Philippines",
      },
    })
  ).id;
});

afterAll(async () => {
  const mine = { event: { clientId: citizen } };
  const where = { userId: citizen };
  await prisma.voucherRedemption.deleteMany({ where });
  await prisma.eventAssetTransaction.deleteMany({ where: mine });
  await prisma.eventVenueTransaction.deleteMany({ where: mine });
  await prisma.payment.deleteMany({ where: { invoice: { payerId: citizen } } });
  await prisma.invoice.deleteMany({ where: { payerId: citizen } });
  await prisma.booking.deleteMany({ where });
  await prisma.event.deleteMany({ where: { clientId: citizen } });
  await prisma.assetBooking.deleteMany({ where });
  await prisma.serviceBooking.deleteMany({ where });
  const promotion = { name: { startsWith: `Money ${run}` } };
  await prisma.voucher.deleteMany({ where: { promotion } });
  await prisma.promotion.deleteMany({ where: promotion });
  await prisma.asset.deleteMany({ where: { ownerId: supplier } });
  await prisma.service.deleteMany({ where: { ownerId: supplier } });
  await prisma.venue.deleteMany({ where: { mayorId: supplier } });
  await prisma.user.deleteMany({ where: { id: { in: [citizen, supplier] } } });
});

describe.each([
  ["the separate fees", 5],
  ["the one service fee", 11.5],
])("a voucher under %s", (_, percent) => {
  beforeAll(async () => {
    if (percent === 5) return;
    policy = (
      await prisma.feePolicyVersion.create({
        data: {
          mode: "unified",
          percentage: percent,
          activatedAt: new Date(),
          approvalReference: "test",
        },
      })
    ).id;
  });
  afterAll(async () => {
    if (!policy) return;
    for (const m of ["event", "assetBooking", "serviceBooking"] as const) {
      await (prisma[m] as typeof prisma.event).updateMany({
        where: { feePolicyId: policy },
        data: { feePolicyId: null },
      });
    }
    await prisma.feePolicyVersion.deleteMany({ where: { id: policy } });
    policy = null;
  });

  const cases = KINDS.flatMap((kind) =>
    (["FoxPassport", "the Supplier"] as const).flatMap((funder) =>
      (["percentage", "fixed"] as const).map(
        (type) => [kind, type, funder] as const,
      ),
    ),
  );
  it.each(cases)("%s, %s, paid for by %s", async (kind, type, funder) => {
    const own = funder === "the Supplier";
    const code = await voucher({
      own: own ? kind : undefined,
      type,
      value: type === "fixed" ? 33.33 : 15,
    });
    const b = await buy(kind, code);
    const price = cents(PRICE);
    const discount = type === "fixed" ? 3333 : 5000;
    expect(b.discount).toBe(discount);
    expect(cents(b.quote.totalAmount)).toBe(b.total);
    expect(b.fee).toBe(Math.round(((price - discount) * percent) / 100));
    expect(b.total).toBe(price - discount + b.fee);
    // FoxPassport's voucher costs the Supplier nothing.
    expect(await b.due()).toBe(own ? price - discount : price);
  });

  it("pays the venue in full when gear is added to its booking", async () => {
    const b = await buy("venue", await voucher({}));
    await BookingSvc.addAdHocItem({
      bookingId: b.id,
      userId: citizen,
      kind: "asset",
      itemId: extra,
      quantity: 1,
      idempotencyKey: `m-${Math.random()}`,
    });
    expect(await b.due()).toBe(cents(PRICE));
  });
});

describe("a voucher for one use", () => {
  it.each(KINDS)("isn't taken for a second %s booking", async (kind) => {
    const code = await voucher({ perUserLimit: 1 });
    await buy(kind, code);
    await expect(buy(kind, code)).rejects.toThrow(/haven't paid for yet/);
  });

  it("is taken by one of two bookings made at the same moment", async () => {
    const code = await voucher({ perUserLimit: 1 });
    const made = await Promise.allSettled([
      buy("asset", code),
      buy("service", code),
      buy("venue", code),
    ]);
    expect(made.filter((m) => m.status === "fulfilled")).toHaveLength(1);
  });

  it("can be used again once the unpaid booking is cancelled", async () => {
    const code = await voucher({ perUserLimit: 1 });
    const first = await buy("asset", code);
    await prisma.assetBooking.update({
      where: { id: first.id },
      data: { status: "cancelled" },
    });
    await expect(buy("asset", code)).resolves.toBeTruthy();
  });
});
