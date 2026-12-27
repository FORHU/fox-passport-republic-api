import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import request from "supertest";
import type { ItemBookingStatus } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

/**
 * api#839: before cancelling a gear or service booking, the Citizen sees what
 * the cancellation would refund. Each outcome is compared with what cancelling
 * the same booking then refunds. Real database; Stripe is mocked.
 */

const refundsCreate = vi.hoisted(() =>
  vi.fn(async (args: { amount: number }) => ({
    id: `re_test_${Math.random().toString(36).slice(2)}`,
    status: "succeeded",
    amount: args.amount,
  })),
);
vi.mock("stripe", () => ({
  default: class {
    refunds = { create: refundsCreate };
    transfers = { createReversal: vi.fn() };
  },
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const runId = `prev839-${Date.now()}`;
const inHours = (n: number) => new Date(Date.now() + n * 3_600_000);

describe.each(["asset", "service"] as const)("%s cancel preview", (kind) => {
  let citizen = "";
  let owner = "";
  let stranger = "";
  let listingId = "";

  const user = async (tag: string) =>
    (
      await prisma.user.create({
        data: { email: `${tag}.${kind}.${runId}@example.com`, name: tag },
      })
    ).id;

  /** 48h or more before: 100%. 24h or more: 50%. Later: nothing. */
  const tiers = {
    name: "tiers",
    rules: [
      { hoursBeforeEvent: 48, refundPercent: 100 },
      { hoursBeforeEvent: 24, refundPercent: 50 },
    ],
  };

  const book = async ({
    hours = 100,
    status = "confirmed" as ItemBookingStatus,
    paid = true,
    policy = tiers as typeof tiers | { name: null; rules: [] },
    total = 1001.01,
    noEnd = false,
  } = {}) => {
    const shared = {
      userId: citizen,
      totalAmount: total,
      platformFeeAmount: 0,
      status,
      cancellationPolicySnapshot: policy,
      ...(paid && {
        paymentStatus: "paid" as const,
        paymentTransactionId: `pi_${Math.random().toString(36).slice(2)}`,
      }),
    };
    const row =
      kind === "asset"
        ? await prisma.assetBooking.create({
            data: {
              ...shared,
              assetId: listingId,
              startDate: inHours(hours),
              endDate: inHours(hours + 24),
              quantity: 1,
              fulfillmentType: "pickup",
            },
          })
        : await prisma.serviceBooking.create({
            data: {
              ...shared,
              serviceId: listingId,
              scheduledDate: inHours(hours),
              // Like gear, a service ends a day after it starts, unless the
              // test wants one with no end, which is over once it starts.
              ...(!noEnd && { endDate: inHours(hours + 24) }),
              location: "Somewhere",
            },
          });
    return row.id;
  };

  const auth = (userId: string) =>
    `Bearer ${createTestToken(userId, `${userId}@example.com`)}`;
  const preview = (id: string, as = citizen) =>
    request(app)
      .get(`/api/v1/${kind}/bookings/${id}/cancel-preview`)
      .set("Authorization", auth(as));
  const cancel = (id: string, as = citizen) =>
    request(app)
      .delete(`/api/v1/${kind}/bookings/${id}`)
      .set("Authorization", auth(as));
  const refundsOf = (id: string) =>
    prisma.refund.findMany({
      where:
        kind === "asset" ? { assetBookingId: id } : { serviceBookingId: id },
    });
  const statusOf = async (id: string) =>
    (kind === "asset"
      ? await prisma.assetBooking.findUniqueOrThrow({ where: { id } })
      : await prisma.serviceBooking.findUniqueOrThrow({ where: { id } })
    ).status;

  beforeAll(async () => {
    [citizen, owner, stranger] = await Promise.all(
      ["citizen", "owner", "stranger"].map(user),
    );
    const listing = {
      ownerId: owner,
      name: `Listing ${runId}`,
      description: "d",
      price: 1000,
      billingRate: "daily" as const,
    };
    listingId =
      kind === "asset"
        ? (
            await prisma.asset.create({
              data: { ...listing, category: "audio" },
            })
          ).id
        : (
            await prisma.service.create({
              data: { ...listing, category: "dj", status: "available" },
            })
          ).id;
  });

  beforeEach(() => {
    refundsCreate.mockClear();
  });

  afterAll(async () => {
    await prisma.refund.deleteMany({
      where: {
        OR: [
          { assetBooking: { userId: citizen } },
          { serviceBooking: { userId: citizen } },
        ],
      },
    });
    await prisma.bookingPriceLine.deleteMany({
      where: {
        OR: [
          { assetBooking: { userId: citizen } },
          { serviceBooking: { userId: citizen } },
        ],
      },
    });
    await prisma.assetBooking.deleteMany({ where: { userId: citizen } });
    await prisma.serviceBooking.deleteMany({ where: { userId: citizen } });
    await prisma.asset.deleteMany({ where: { ownerId: owner } });
    await prisma.service.deleteMany({ where: { ownerId: owner } });
    await prisma.user.deleteMany({
      where: { id: { in: [citizen, owner, stranger] } },
    });
  });

  it.each([
    ["in full", { hours: 100 }, 100, 1001.01],
    // Half of 1001.01 is 500.505: shown as the cents Stripe is asked for.
    ["in part", { hours: 30 }, 50, 500.51],
    ["nothing, too late for the policy", { hours: 5 }, 0, 0],
    [
      "in full with no policy",
      { hours: 5, policy: { name: null, rules: [] as [] } },
      100,
      1001.01,
    ],
    [
      "nothing with no policy, once it started",
      { hours: -1, policy: { name: null, rules: [] as [] } },
      0,
      0,
    ],
  ] as const)(
    "shows what cancelling then refunds: %s",
    async (_name, booking, percent, amount) => {
      const id = await book(booking);
      const { status, body } = await preview(id);
      expect(status).toBe(200);
      expect(body.data).toMatchObject({
        eligible: true,
        refundPercent: percent,
        totalPaid: 1001.01,
        estimatedRefund: amount,
        currency: "PHP",
      });
      expect(body.data.message).toBeTruthy();

      // Asking changed nothing.
      expect(await statusOf(id)).toBe("confirmed");
      expect(await refundsOf(id)).toEqual([]);
      expect(refundsCreate).not.toHaveBeenCalled();

      expect((await cancel(id)).status).toBe(200);
      const asked = refundsCreate.mock.calls[0]?.[0].amount ?? 0;
      expect(asked / 100).toBe(body.data.estimatedRefund);
      const [refund] = await refundsOf(id);
      expect(refund.reason).toBe(body.data.message);
    },
  );

  it("doesn't refund again what an earlier change gave back or kept", async () => {
    // Bought 4 days for 4,000. Two were given up when half came back, so
    // 1,000 was refunded, 1,000 kept, and 3,000 of the money is still held.
    const id = await book({ total: 3000 });
    const row = {
      ...(kind === "asset" ? { assetBookingId: id } : { serviceBookingId: id }),
      item: "base" as const,
      unitPrice: 1000,
      billingRate: "daily" as const,
      feePercent: 0,
    };
    const bought = await prisma.bookingPriceLine.create({
      data: {
        ...row,
        kind: "original",
        units: 4,
        itemsAmount: 4000,
        platformFeeAmount: 0,
        totalAmount: 4000,
      },
    });
    await prisma.bookingPriceLine.create({
      data: {
        ...row,
        kind: "reduction",
        reversesId: bought.id,
        units: -2,
        itemsAmount: -1000,
        platformFeeAmount: 0,
        totalAmount: -1000,
        refundPercent: 50,
      },
    });

    // Only the two days still booked come back, though 100% applies.
    const { body } = await preview(id);
    expect(body.data).toMatchObject({
      eligible: true,
      refundPercent: 100,
      totalPaid: 3000,
      stillBooked: 2000,
      estimatedRefund: 2000,
    });
    expect((await cancel(id)).status).toBe(200);
    expect(refundsCreate.mock.calls[0][0].amount).toBe(200000);
    expect(refundsCreate).toHaveBeenCalledTimes(1);
  });

  it("says nothing is refunded when nothing was paid", async () => {
    const id = await book({ status: "pending", paid: false });
    const { body } = await preview(id);
    expect(body.data).toMatchObject({
      eligible: true,
      totalPaid: 0,
      estimatedRefund: 0,
    });
    expect(body.data.message).toMatch(/nothing has been paid/i);
    expect((await cancel(id)).status).toBe(200);
    expect(await refundsOf(id)).toEqual([]);
  });

  it.each(["completed", "cancelled", "disputed"] as const)(
    "says a %s booking can't be cancelled",
    async (status) => {
      const id = await book({ status });
      const { status: code, body } = await preview(id);
      expect(code).toBe(200);
      expect(body.data).toMatchObject({
        eligible: false,
        refundPercent: 0,
        estimatedRefund: 0,
      });
      expect(body.data.message).toContain(status);
      expect((await cancel(id)).status).toBe(400);
    },
  );

  // api#894: once its last day has passed, a booking is over. It can't be
  // cancelled, whatever its status still says; the Citizen reports a problem.
  it.each([
    ["confirmed and paid", { hours: -72 }],
    ["still pending", { hours: -72, status: "pending" as const, paid: false }],
    ["active", { hours: -72, status: "active" as const }],
  ])("says a booking that is over can't be cancelled: %s", async (_n, b) => {
    const id = await book(b);
    const before = await statusOf(id);
    const { status: code, body } = await preview(id);
    expect(code).toBe(200);
    expect(body.data).toMatchObject({
      eligible: false,
      refundPercent: 0,
      estimatedRefund: 0,
    });
    expect(body.data.message).toMatch(/over/i);

    const res = await cancel(id);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/over/i);
    expect(await statusOf(id)).toBe(before);
    expect(await refundsOf(id)).toEqual([]);
    expect(refundsCreate).not.toHaveBeenCalled();
  });

  it("can still be cancelled once started, until it is over", async () => {
    // Started an hour ago, ends in 23 hours: not over yet.
    const id = await book({ hours: -1, policy: { name: null, rules: [] } });
    expect((await preview(id)).body.data.eligible).toBe(true);
    expect((await cancel(id)).status).toBe(200);
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("re-checks the end in the same write as the cancel", async () => {
    // A request that read the booking before it ended still can't cancel it:
    // the write itself refuses once the end has passed.
    const id = await book({ hours: 1 });
    const later = new Date(Date.now() + 30 * 3_600_000);
    const { default: Repo } =
      kind === "asset"
        ? await import("../src/modules/asset-booking/asset-booking.repository")
        : await import("../src/modules/service-booking/service-booking.repository");
    expect(await Repo.cancel(id, prisma, later)).toBeNull();
    expect(await statusOf(id)).toBe("confirmed");
    expect(await Repo.cancel(id, prisma)).not.toBeNull();
    expect(await statusOf(id)).toBe("cancelled");
  });

  it("is only for the person who booked", async () => {
    const id = await book();
    for (const other of [owner, stranger]) {
      const { status, body } = await preview(id, other);
      expect(status).toBe(404);
      expect(body.data).toBeUndefined();
    }
    const signedOut = await request(app).get(
      `/api/v1/${kind}/bookings/${id}/cancel-preview`,
    );
    expect(signedOut.status).toBe(401);
  });

  // api#899: a stranger can't tell someone else's booking from a missing one
  // on any route that acts on it. The listing's owner, who has a part in the
  // booking, still hears why they can't cancel it.
  it.each([
    ["DELETE", "", undefined],
    ["PATCH", "/status", { status: "completed" }],
    ["PATCH", "/confirm-arrival", {}],
    ["PATCH", "/dispute", { reason: "Nothing arrived at all" }],
    ["PATCH", "/provider-cancel", { reason: "Can no longer supply it" }],
    ["POST", "/confirm", { transactionId: "pi_test_899", method: "card" }],
  ] as const)(
    "answers a stranger as if the booking didn't exist: %s %s",
    async (method, path, body) => {
      const id = await book();
      const call = (bookingId: string) => {
        const url = `/api/v1/${kind}/bookings/${bookingId}${path}`;
        const r =
          method === "DELETE"
            ? request(app).delete(url)
            : method === "PATCH"
              ? request(app).patch(url)
              : request(app).post(url);
        return r.set("Authorization", auth(stranger)).send(body ?? {});
      };
      const missing = await call("00000000-0000-4000-8000-000000000000");
      expect(missing.status).toBeGreaterThanOrEqual(400);
      const res = await call(id);
      expect(res.status).toBe(missing.status);
      expect(res.body).toEqual(missing.body);
      expect(await statusOf(id)).toBe("confirmed");
      expect(await refundsOf(id)).toEqual([]);
    },
  );

  it("tells the listing's owner only the person who booked can cancel", async () => {
    const id = await book();
    const res = await cancel(id, owner);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(
      "Only the person who booked this can cancel it",
    );
    expect(await statusOf(id)).toBe("confirmed");
  });

  it.runIf(kind === "service")(
    "treats a service with no end as over once it has started",
    async () => {
      const id = await book({ hours: -2, noEnd: true });
      expect((await preview(id)).body.data.eligible).toBe(false);
      expect((await cancel(id)).status).toBe(400);
      expect(await statusOf(id)).toBe("confirmed");
    },
  );
});
