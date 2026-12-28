import { describe, it, expect, vi, beforeEach } from "vitest";
import { Prisma, PayoutSourceType } from "@prisma/client";

/**
 * api#660 (audit INT-01): when an Event booking completes, a Supplier whose
 * line was declined (`rejected`) or replaced (`cancelled`) is not paid, and
 * no investor share is paid on such a venue line. The replacement, on its own
 * line, is paid once; approved and still-pending lines are paid as before.
 *
 * Prisma and Stripe are stubbed; the payout steps the test isn't about
 * (payment references, paid date, commission) are stubbed on the service.
 */

vi.mock("stripe", () => ({
  default: class {
    transfers = { create: vi.fn(), list: vi.fn(), createReversal: vi.fn() };
  },
}));

const db = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("../src/utils/prisma", () => ({
  prisma: {
    booking: {
      findUnique: db.findUnique,
      // Clears the "payouts due" mark (api#954).
      updateMany: async () => ({ count: 1 }),
    },
    // No change was paid for on its own (api#851).
    bookingEditRequest: { findFirst: async () => null },
  },
}));

const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;
// The private steps, reached the way the existing payout specs do.
const svc = PayoutSvc as unknown as Record<
  string,
  (...a: unknown[]) => unknown
>;

const price = (n: number) => new Prisma.Decimal(n);

const line = (id: string, status: string, providerId: string, n = 1000) => ({
  id,
  status,
  providerId,
  agreedPrice: price(n),
  included: true,
});

const booking = (lines: {
  asset?: ReturnType<typeof line>[];
  service?: ReturnType<typeof line>[];
  venue?: (ReturnType<typeof line> & { venueId: string })[];
}) => ({
  id: "b1",
  eventId: "e1",
  event: { organizerId: "ef1", voucherId: null, discountAmount: price(0) },
  assetTransactions: lines.asset ?? [],
  serviceTransactions: lines.service ?? [],
  venueTransactions: lines.venue ?? [],
});

let paid: { providerId: string; sourceType: string; sourceId: string }[];
let investorSplits: string[];

beforeEach(() => {
  vi.restoreAllMocks();
  paid = [];
  investorSplits = [];
  vi.spyOn(svc, "payTogether").mockImplementation(async (orders: unknown) => {
    for (const o of orders as typeof paid) {
      const { providerId, sourceType, sourceId } = o;
      paid.push({ providerId, sourceType, sourceId });
    }
  });
  vi.spyOn(svc, "eventPaymentReferences").mockResolvedValue({
    byLine: new Map(),
    latest: null,
  });
  vi.spyOn(svc, "eventBookingPaidAt").mockResolvedValue(new Date());
  vi.spyOn(svc, "chargedLinesForBooking").mockResolvedValue(new Map());
  vi.spyOn(svc, "eventFoxerCommission").mockReturnValue(price(0));
  vi.spyOn(svc, "isProviderFundedDiscount").mockResolvedValue(false);
  vi.spyOn(svc, "splitForInvestors").mockImplementation(
    async (amount: unknown, _target: unknown, sourceId: unknown) => {
      investorSplits.push(sourceId as string);
      return amount as number;
    },
  );
});

const suppliersPaid = () =>
  paid
    .filter((p) => p.sourceType !== PayoutSourceType.event_host_markup)
    .map((p) => p.sourceId)
    .sort();

describe("Event payouts skip declined and replaced lines (api#660)", () => {
  it.each(["rejected", "cancelled"])(
    "pays no gear, service or venue Supplier whose line is %s",
    async (status) => {
      db.findUnique.mockResolvedValue(
        booking({
          asset: [line("a-gone", status, "p1"), line("a-ok", "approved", "p2")],
          service: [
            line("s-gone", status, "p3"),
            line("s-ok", "approved", "p4"),
          ],
          venue: [
            { ...line("v-gone", status, "p5"), venueId: "venue-1" },
            { ...line("v-ok", "approved", "p6"), venueId: "venue-2" },
          ],
        }),
      );

      await PayoutSvc.createPayoutsForEventBooking("b1");

      expect(suppliersPaid()).toEqual(["a-ok", "s-ok", "v-ok"]);
    },
  );

  it("pays no investor share on a declined venue line", async () => {
    db.findUnique.mockResolvedValue(
      booking({
        venue: [
          { ...line("v-gone", "rejected", "p5"), venueId: "venue-1" },
          { ...line("v-ok", "approved", "p6"), venueId: "venue-2" },
        ],
      }),
    );

    await PayoutSvc.createPayoutsForEventBooking("b1");

    // The Event Foxer's own split uses the booking id.
    expect(investorSplits.filter((id) => id !== "b1")).toEqual(["v-ok"]);
  });

  it("pays the replacement once and the replaced Supplier nothing", async () => {
    db.findUnique.mockResolvedValue(
      booking({
        service: [
          line("s-old", "cancelled", "replaced"),
          line("s-new", "approved", "replacement"),
        ],
      }),
    );

    await PayoutSvc.createPayoutsForEventBooking("b1");

    const suppliers = paid.filter(
      (p) => p.sourceType === PayoutSourceType.event_service_transaction,
    );
    expect(suppliers).toEqual([
      {
        providerId: "replacement",
        sourceType: PayoutSourceType.event_service_transaction,
        sourceId: "s-new",
      },
    ]);
  });

  it.each(["approved", "pending", "pending_provider_confirmation"])(
    "still pays a %s line, as before",
    async (status) => {
      db.findUnique.mockResolvedValue(
        booking({ asset: [line("a1", status, "p1")] }),
      );

      await PayoutSvc.createPayoutsForEventBooking("b1");

      expect(suppliersPaid()).toEqual(["a1"]);
    },
  );

  it("still pays a direct venue booking and the Event Foxer", async () => {
    db.findUnique.mockResolvedValue(
      booking({
        venue: [{ ...line("v1", "approved", "p6"), venueId: "venue-1" }],
      }),
    );

    await PayoutSvc.createPayoutsForEventBooking("b1");

    expect(paid.map((p) => p.sourceType).sort()).toEqual(
      [
        PayoutSourceType.event_host_markup,
        PayoutSourceType.event_venue_transaction,
      ].sort(),
    );
  });
});
