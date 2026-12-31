import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import "./setup";
import { prisma } from "../src/utils/prisma";

/**
 * api#964: a payment that lands once its booking, event or sponsorship is
 * cancelled goes back in full, once, and pays nobody. Real database; a Stripe
 * that keeps the payments and refunds.
 */
const bank = vi.hoisted(() => ({
  intents: new Map<string, object>(),
  refunds: [] as { payment_intent: string; amount: number }[],
  transfers: 0,
}));
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));
vi.mock("../src/utils/emails/cancellation", () => ({
  sendBookingCancelledEmail: vi.fn().mockResolvedValue(true),
}));
vi.mock("../src/utils/emails/confirmation", () => ({
  sendBookingConfirmationEmail: vi.fn().mockResolvedValue(true),
}));
vi.mock("stripe", () => ({
  default: class {
    paymentIntents = {
      cancel: vi.fn().mockRejectedValue(new Error("already succeeded")),
      create: vi.fn(),
      retrieve: async (id: string) => bank.intents.get(id),
    };
    refunds = {
      create: async (a: { payment_intent: string; amount: number }) => {
        bank.refunds.push(a);
        return { id: `re_${Math.random()}`, status: "succeeded" };
      },
    };
    transfers = {
      create: async () => {
        bank.transfers++;
        return { id: `tr_${Math.random()}` };
      },
      createReversal: vi.fn(),
    };
    webhooks = { constructEvent: vi.fn() };
  },
}));

import BookingSvc from "../src/modules/booking/booking.service";
import AssetBookingSvc from "../src/modules/asset-booking/asset-booking.service";
import ServiceBookingSvc from "../src/modules/service-booking/service-booking.service";
import HostDecline from "../src/modules/booking/booking-host-decline.service";
import EventCheckoutSvc from "../src/modules/payment/event-checkout.service";
import InvoiceSvc from "../src/modules/payment/invoice.service";
import PaymentSvc from "../src/modules/payment/payment.service";
import WebhookSvc from "../src/modules/payment/webhook.service";

describe("a payment that lands after the cancellation (api#964)", () => {
  const run = Math.random().toString(36).slice(2, 8);
  const HOUR = 3_600_000;
  let owner: string, citizen: string, venue: string, asset: string;
  let service: string, policy: string;
  let day = 20;
  let n = 0;

  beforeAll(async () => {
    const person = async (name: string) =>
      (
        await prisma.user.create({
          data: {
            email: `late_${name}_${run}@test.com`,
            password: "pw",
            name,
            isEmailVerified: true,
          },
        })
      ).id;
    owner = await person("owner");
    citizen = await person("citizen");
    policy = (
      await prisma.cancellationPolicy.create({
        data: {
          name: `Late ${run}`,
          rules: { create: [{ hoursBeforeEvent: 1, refundPercent: 50 }] },
        },
      })
    ).id;
    venue = (
      await prisma.venue.create({
        data: {
          mayorId: owner,
          category: "indoor",
          name: `Late hall ${run}`,
          description: "d",
          capacity: 10,
          price: 1000,
          billingRate: "daily",
          address: "1 Test Street",
          city: "Manila",
          country: "Philippines",
          status: "available",
          cancellationPolicyId: policy,
        },
      })
    ).id;
    asset = (
      await prisma.asset.create({
        data: {
          ownerId: owner,
          category: "equipment",
          name: `Late light ${run}`,
          description: "d",
          quantity: 50,
          price: 1000,
          billingRate: "daily",
          status: "available",
        },
      })
    ).id;
    service = (
      await prisma.service.create({
        data: {
          ownerId: owner,
          category: "catering",
          name: `Late food ${run}`,
          description: "d",
          price: 1000,
          billingRate: "daily",
          status: "available",
        },
      })
    ).id;
  });
  beforeEach(() => {
    bank.refunds.length = 0;
    bank.transfers = 0;
  });
  afterAll(async () => {
    const mine = { userId: citizen };
    const bookings = await prisma.booking.findMany({ where: mine });
    const eventId = { in: bookings.map((b) => b.eventId) };
    const payment = {
      OR: [
        { invoice: { payerId: citizen } },
        { assetBooking: mine },
        { serviceBooking: mine },
      ],
    };
    await prisma.refund.deleteMany({
      where: { OR: [{ payment }, { booking: mine }] },
    });
    await prisma.payoutDeduction.deleteMany({ where: { providerId: owner } });
    await prisma.payout.deleteMany({ where: { providerId: owner } });
    await prisma.payment.deleteMany({ where: payment });
    const invoice = { payerId: citizen };
    await prisma.checkout.deleteMany({ where: { invoice } });
    await prisma.invoiceItem.deleteMany({ where: { invoice } });
    await prisma.invoice.deleteMany({ where: invoice });
    await prisma.partnershipProposal.deleteMany({
      where: { partnerId: citizen },
    });
    await prisma.eventVenueTransaction.deleteMany({ where: { eventId } });
    await prisma.booking.deleteMany({ where: mine });
    await prisma.assetBooking.deleteMany({ where: mine });
    await prisma.serviceBooking.deleteMany({ where: mine });
    await prisma.event.deleteMany({ where: { id: eventId } });
    await prisma.venue.deleteMany({ where: { id: venue } });
    await prisma.asset.deleteMany({ where: { id: asset } });
    await prisma.service.deleteMany({ where: { id: service } });
    await prisma.cancellationPolicy.deleteMany({ where: { id: policy } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, citizen] } } });
  });

  /** A payment Stripe took for a booking, before we heard of it. */
  const taken = (bookingId: string, pesos: number) => {
    const intent = {
      id: `pi_late_${run}_${++n}`,
      amount: Math.round(pesos * 100),
      currency: "php",
      status: "succeeded",
      metadata: { bookingId },
    };
    bank.intents.set(intent.id, intent);
    return intent;
  };
  type Taken = ReturnType<typeof taken>;
  const webhook = (object: Taken) =>
    PaymentSvc.handleStripeEvent({
      type: "payment_intent.succeeded",
      data: { object },
    } as never);
  const given = (intent: string) =>
    bank.refunds
      .filter((r) => r.payment_intent === intent)
      .map((r) => r.amount / 100);

  describe("for an event or venue booking", () => {
    const booked = async () => {
      const start = new Date(Date.now() + (day += 3) * 24 * HOUR);
      const b = await BookingSvc.createBooking({
        userId: citizen,
        venueId: venue,
        guestCount: 5,
        startDate: start,
        endDate: new Date(start.getTime() + 6 * HOUR),
      });
      const { totalAmount } = await prisma.booking.findUniqueOrThrow({
        where: { id: b.id },
      });
      return { id: b.id, eventId: b.eventId, total: totalAmount.toNumber() };
    };
    type Booked = Awaited<ReturnType<typeof booked>>;
    const statusOf = async (b: Booked) =>
      (await prisma.booking.findUniqueOrThrow({ where: { id: b.id } })).status;
    const report = (b: Booked, p: Taken) =>
      BookingSvc.confirmPayment(
        b.id,
        { amount: 1, method: "stripe", transactionId: p.id },
        { userId: citizen },
      );
    const cancel = (b: Booked) => BookingSvc.cancelWithRefunds(b.id, citizen);

    it.each([
      ["the citizen cancelled", cancel],
      ["the host declined", (b: Booked) => HostDecline.decline(b.id, owner)],
      [
        "it expired",
        (b: Booked) =>
          prisma.booking.update({
            where: { id: b.id },
            data: { status: "cancelled" },
          }),
      ],
    ])("gives all of it back once after %s", async (_, close) => {
      const b = await booked();
      const p = taken(b.id, b.total);
      await close(b);
      await Promise.all([webhook(p), webhook(p)]);
      await webhook(p);

      expect(given(p.id)).toEqual([b.total]);
      expect(await statusOf(b)).toBe("cancelled");
      expect(
        await prisma.payment.findUnique({
          where: { providerReference: p.id },
        }),
      ).toMatchObject({ status: "refunded" });
    });

    it("gives back one that was short too", async () => {
      const b = await booked();
      const p = taken(b.id, 10);
      await cancel(b);
      await webhook(p);
      expect(given(p.id)).toEqual([10]);
    });

    it("tells the payer whose page reports it", async () => {
      const b = await booked();
      const p = taken(b.id, b.total);
      await cancel(b);
      for (let i = 0; i < 2; i++) {
        await expect(report(b, p)).rejects.toMatchObject({
          code: "PAID_AFTER_CANCELLATION",
        });
      }
      await webhook(p);
      expect(given(p.id)).toEqual([b.total]);
    });

    it("leaves a payment the cancellation refunded by its policy", async () => {
      const b = await booked();
      const p = taken(b.id, b.total);
      await webhook(p);
      expect(await statusOf(b)).toBe("confirmed");
      await cancel(b);
      const half = given(p.id);
      expect(half).toEqual([b.total / 2]);
      await webhook(p);
      const again = await report(b, p).catch((e) => e);
      expect(again.code).not.toBe("PAID_AFTER_CANCELLATION");
      expect(given(p.id)).toEqual(half);
    });

    it("never keeps or doubles it when the two meet", async () => {
      for (let i = 0; i < 6; i++) {
        const b = await booked();
        const p = taken(b.id, b.total);
        await Promise.allSettled([webhook(p), cancel(b)]);
        await webhook(p);
        expect(await statusOf(b)).toBe("cancelled");
        const back = given(p.id);
        expect(back).toHaveLength(1);
        // By the policy when the cancellation saw it, all of it otherwise.
        expect([b.total / 2, b.total]).toContain(back[0]);
      }
    });

    describe("by the event checkout", () => {
      const checkout = async (
        items: { sourceType: string; sourceId: string }[],
      ) => {
        const invoice = await InvoiceSvc.createInvoice({
          payerId: citizen,
          items: items.map((i) => ({
            amount: 1000,
            description: "x",
            ...i,
          })) as never,
        });
        const session = `cs_late_${run}_${++n}`;
        await prisma.checkout.create({
          data: {
            invoiceId: invoice.id,
            provider: "stripe",
            providerSessionId: session,
            status: "active",
          } as never,
        });
        const intent = `pi_late_${run}_${++n}`;
        const paid = () =>
          WebhookSvc.handlePaymentSuccess(session, intent, 1000, "php");
        return { invoice: invoice.id, intent, paid };
      };
      const lineOf = async (b: Booked) => ({
        sourceType: "event_venue_transaction",
        sourceId: (
          await prisma.eventVenueTransaction.findFirstOrThrow({
            where: { bookingId: b.id },
          })
        ).id,
      });
      const statusOfInvoice = async (id: string) =>
        (await prisma.invoice.findUniqueOrThrow({ where: { id } })).status;

      it("gives it back once, and pays nobody", async () => {
        const b = await booked();
        const c = await checkout([await lineOf(b)]);
        await EventCheckoutSvc.cancelEvent(b.eventId, citizen);
        await Promise.all([c.paid(), c.paid()]);
        await c.paid();
        expect(given(c.intent)).toEqual([1000]);
        expect(await statusOf(b)).toBe("cancelled");
        expect(await statusOfInvoice(c.invoice)).not.toBe("paid");
        expect(bank.transfers).toBe(0);
      });

      it("keeps it while another booking it paid for is on", async () => {
        const [a, b] = [await booked(), await booked()];
        const c = await checkout([await lineOf(a), await lineOf(b)]);
        await cancel(a);
        await c.paid();
        expect(given(c.intent)).toEqual([]);
        expect(await statusOfInvoice(c.invoice)).toBe("paid");
      });

      it("gives back a sponsorship cancelled before it was paid", async () => {
        const b = await booked();
        const proposal = await prisma.partnershipProposal.create({
          data: {
            partnerId: citizen,
            targetEventId: b.eventId,
            partnershipType: "sponsorship",
            title: "Stage",
            description: "x",
            proposedAmount: 1000,
            status: "accepted",
          },
        });
        const c = await checkout([
          { sourceType: "sponsorship", sourceId: proposal.id },
        ]);
        await InvoiceSvc.cancelInvoice(c.invoice);
        await c.paid();
        await c.paid();
        expect(given(c.intent)).toEqual([1000]);
        expect(
          await prisma.payout.count({ where: { sourceId: proposal.id } }),
        ).toBe(0);
      });
    });
  });

  describe.each(["asset", "service"] as const)("for %s bookings", (kind) => {
    const booked = async (status: "pending" | "cancelled") => {
      const at = new Date(Date.now() + (day += 3) * 24 * HOUR);
      const data = { userId: citizen, status, totalAmount: 1000 };
      return kind === "asset"
        ? prisma.assetBooking.create({
            data: {
              ...data,
              assetId: asset,
              quantity: 1,
              startDate: at,
              endDate: new Date(at.getTime() + HOUR),
            },
          })
        : prisma.serviceBooking.create({
            data: {
              ...data,
              serviceId: service,
              scheduledDate: at,
              location: "Manila",
            },
          });
    };
    const report = (id: string, p: Taken) =>
      (kind === "asset" ? AssetBookingSvc : ServiceBookingSvc).confirmPayment(
        id,
        p.id,
        "stripe",
        citizen,
      );

    it("gives all of it back once", async () => {
      const b = await booked("cancelled");
      const p = taken(b.id, 1000);
      await Promise.all([webhook(p), webhook(p)]);
      await expect(report(b.id, p)).rejects.toMatchObject({
        code: "PAID_AFTER_CANCELLATION",
      });
      expect(given(p.id)).toEqual([1000]);
    });

    it("still confirms one paid in time", async () => {
      const b = await booked("pending");
      const p = taken(b.id, 1000);
      await webhook(p);
      expect(await report(b.id, p)).toMatchObject({ status: "confirmed" });
      expect(given(p.id)).toEqual([]);
    });

    it("gives back a second payment and leaves the first, and the owner's part, alone", async () => {
      const b = await booked("pending");
      const [first, second] = [taken(b.id, 1000), taken(b.id, 1000)];
      await webhook(first);
      await Promise.all([webhook(second), webhook(second)]);
      await webhook(second);
      await expect(report(b.id, second)).rejects.toMatchObject({
        code: "PAID_TWICE",
      });
      // Stripe repeats the first one too: it is still the booking's.
      await webhook(first);

      expect(given(second.id)).toEqual([1000]);
      expect(given(first.id)).toEqual([]);
      expect(await report(b.id, first)).toMatchObject({ status: "confirmed" });
      expect(
        await prisma.payment.findMany({
          where: { providerReference: { in: [first.id, second.id] } },
          orderBy: { createdAt: "asc" },
          select: { status: true },
        }),
      ).toEqual([{ status: "paid" }, { status: "refunded" }]);
      expect(
        await prisma.payoutDeduction.count({ where: { sourceId: b.id } }),
      ).toBe(0);
    });

    it("keeps one of two that land at the same moment", async () => {
      const b = await booked("pending");
      const both = [taken(b.id, 1000), taken(b.id, 1000)];
      await Promise.all(both.map(webhook));
      await Promise.all(both.map(webhook));
      expect(both.flatMap((p) => given(p.id))).toEqual([1000]);
    });

    it("refuses a payment of another booking", async () => {
      const b = await booked("cancelled");
      const other = await booked("pending");
      const p = taken(other.id, 1000);
      await expect(report(b.id, p)).rejects.toThrow("Booking is cancelled");
      expect(given(p.id)).toEqual([]);
    });
  });
});
