import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import { PayoutSourceType } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { only } from "./helpers/cleanup";

/**
 * api#785 against a real database, with Stripe mocked: a payout is sent, and
 * taken back, in the currency its client was charged in, and the event
 * checkout (pesos only) refuses a listing priced in another one.
 *
 * Deletes only what it creates.
 */

const stripeMock = vi.hoisted(() => ({
  transfersCreate: vi.fn(),
  transfersList: vi.fn(),
  transfersListReversals: vi.fn(),
  transfersCreateReversal: vi.fn(),
}));
vi.mock("stripe", () => ({
  default: class {
    transfers = {
      create: stripeMock.transfersCreate,
      list: stripeMock.transfersList,
      listReversals: stripeMock.transfersListReversals,
      createReversal: stripeMock.transfersCreateReversal,
    };
    paymentIntents = { retrieve: vi.fn(), cancel: vi.fn() };
  },
}));

const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;
const EventCheckoutSvc = (
  await import("../src/modules/payment/event-checkout.service")
).default;

describe("Payout currency (api#785)", () => {
  const runId = Math.random().toString(36).substring(7);
  const userIds: string[] = [];
  const assetIds: string[] = [];
  const bookingIds: string[] = [];
  const eventIds: string[] = [];
  let owner = "";
  let client = "";

  const user = async (key: string, extra: Record<string, unknown> = {}) => {
    const u = await prisma.user.create({
      data: {
        email: `currency-${key}-${runId}@example.com`,
        name: `Currency ${key}`,
        password: "pw",
        isEmailVerified: true,
        ...extra,
      },
    });
    userIds.push(u.id);
    return u.id;
  };

  const makeAsset = async (country: string, currency: string) => {
    const asset = await prisma.asset.create({
      data: {
        ownerId: owner,
        category: "lighting",
        name: "Lights",
        description: "Lights for a stage",
        price: 1000,
        billingRate: "daily",
        country,
        currency,
      },
    });
    assetIds.push(asset.id);
    return asset.id;
  };

  /** A completed gear booking with a 5% fee on top of `items`. */
  const gearBooking = async (
    country: string,
    currency: string,
    items: number,
  ) => {
    const booking = await prisma.assetBooking.create({
      data: {
        assetId: await makeAsset(country, currency),
        userId: client,
        startDate: new Date(Date.now() - 5 * 86_400_000),
        endDate: new Date(Date.now() - 4 * 86_400_000),
        status: "completed",
        paymentStatus: "paid",
        totalAmount: items * 1.05,
        platformFeeAmount: items * 0.05,
      },
    });
    bookingIds.push(booking.id);
    return booking.id;
  };

  const payoutOf = (sourceId: string) =>
    prisma.payout.findFirstOrThrow({ where: { sourceId } });

  beforeAll(async () => {
    owner = await user("owner", {
      paymentAccount: {
        create: {
          stripeAccountId: `acct_cur_${runId}`,
          stripePayoutsEnabled: true,
        },
      },
    });
    client = await user("client");
  });

  afterAll(async () => {
    await prisma.payout.deleteMany({ where: { providerId: only(owner) } });
    await prisma.eventAssetTransaction.deleteMany({
      where: { eventId: only(...eventIds) },
    });
    await prisma.booking.deleteMany({ where: { eventId: only(...eventIds) } });
    await prisma.event.deleteMany({ where: { id: only(...eventIds) } });
    await prisma.assetBooking.deleteMany({
      where: { id: only(...bookingIds) },
    });
    await prisma.asset.deleteMany({ where: { id: only(...assetIds) } });
    await prisma.user.deleteMany({ where: { id: only(...userIds) } });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    stripeMock.transfersCreate.mockImplementation(async () => ({
      id: `tr_${Math.random().toString(36).slice(2)}`,
    }));
    stripeMock.transfersList.mockResolvedValue({ data: [] });
    stripeMock.transfersListReversals.mockResolvedValue({ data: [] });
    stripeMock.transfersCreateReversal.mockResolvedValue({ id: "trr_1" });
  });

  it.each([
    ["Philippines", "PHP", 10000, 1_000_000, "php"],
    ["United States", "USD", 100, 10_000, "usd"],
    // Yen has no smaller unit: 10,000 is sent as 10,000.
    ["Japan", "JPY", 10000, 10_000, "jpy"],
  ])(
    "pays a booking in %s in %s",
    async (country, currency, items, amount, sent) => {
      const id = await gearBooking(country, currency, items);

      await PayoutSvc.createPayoutsForAssetBooking(id);

      expect(stripeMock.transfersCreate).toHaveBeenCalledTimes(1);
      expect(stripeMock.transfersCreate.mock.calls[0][0]).toMatchObject({
        amount,
        currency: sent,
      });
      expect((await payoutOf(id)).currency).toBe(currency);
    },
  );

  it("sends a row from before payouts had a currency in the right one", async () => {
    const id = await gearBooking("Japan", "JPY", 5000);
    const row = await prisma.payout.create({
      data: {
        providerId: owner,
        sourceType: PayoutSourceType.event_asset_transaction,
        sourceId: id,
        allocationAmount: 5000,
        payoutAmount: 5000,
      },
    });
    expect(row.currency).toBe("PHP");

    await PayoutSvc.fireTransfer(row.id);

    expect(stripeMock.transfersCreate.mock.calls[0][0]).toMatchObject({
      amount: 5000,
      currency: "jpy",
    });
    expect((await payoutOf(id)).currency).toBe("JPY");
  });

  it("takes money back in the payout's currency", async () => {
    const id = await gearBooking("Japan", "JPY", 8000);
    await PayoutSvc.createPayoutsForAssetBooking(id);

    await PayoutSvc.reversePayoutForSource(id, 3000);

    expect(stripeMock.transfersListReversals).toHaveBeenCalledWith(
      expect.any(String),
      { limit: 100 },
    );
    expect(stripeMock.transfersCreateReversal.mock.calls[0][1]).toMatchObject({
      amount: 3000,
    });
  });

  it("totals only peso payouts", async () => {
    const before = (await PayoutSvc.getPayoutsForProvider(owner)).totals.paid;
    await PayoutSvc.createPayoutsForAssetBooking(
      await gearBooking("United States", "USD", 100),
    );
    await PayoutSvc.createPayoutsForAssetBooking(
      await gearBooking("Philippines", "PHP", 700),
    );

    const { totals } = await PayoutSvc.getPayoutsForProvider(owner);

    expect(totals.paid - before).toBe(700);
  });

  it("refuses to bill a listing priced in another currency as pesos", async () => {
    const assetId = await makeAsset("Philippines", "USD");
    const startAt = new Date("2027-08-01T00:00:00.000Z");
    const endAt = new Date("2027-08-02T00:00:00.000Z");
    const event = await prisma.event.create({
      data: {
        clientId: client,
        organizerId: client,
        name: "Currency checkout event",
        description: "desc",
        eventCategory: "corporate",
        startAt,
        endAt,
        guestCount: 10,
        totalAmount: 105,
      },
    });
    eventIds.push(event.id);
    const booking = await prisma.booking.create({
      data: {
        eventId: event.id,
        userId: client,
        guestCount: 10,
        totalAmount: 105,
        status: "pending",
        startAt,
        endAt,
      },
    });
    await prisma.eventAssetTransaction.create({
      data: {
        eventId: event.id,
        bookingId: booking.id,
        assetId,
        providerId: owner,
        quantity: 1,
        status: "pending",
        agreedPrice: 100,
      },
    });

    for (const attempt of [
      () => EventCheckoutSvc.createEventCheckout(event.id, client),
      () => EventCheckoutSvc.getPaymentSummary(event.id, client),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        code: "CURRENCY_MISMATCH",
      });
    }
    expect(
      await prisma.invoiceItem.count({
        where: { invoice: { payerId: client } },
      }),
    ).toBe(0);
  });
});
