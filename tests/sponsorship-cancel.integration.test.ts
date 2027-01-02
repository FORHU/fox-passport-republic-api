import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PayoutSourceType } from "@prisma/client";
import { prisma } from "../src/utils/prisma";

/**
 * api#956: cancelling a sponsorship refunds it once, frees its voucher and takes
 * its payout back, also when it stops halfway, and its invoice follows the
 * refund. Real database; a Stripe that keeps count and refuses too much.
 */
const bank = vi.hoisted(() => ({
  paid: new Map<string, number>(),
  answer: "succeeded",
  refunds: [] as {
    id: string;
    payment_intent: string;
    amount: number;
    status: string;
    metadata: Record<string, string>;
  }[],
  sent: 0,
  back: 0,
}));
vi.mock("stripe", () => {
  let n = 0;
  return {
    default: class {
      webhooks = { constructEvent: vi.fn() };
      paymentIntents = { retrieve: async () => ({}), cancel: vi.fn() };
      checkout = { sessions: { create: vi.fn(), expire: vi.fn() } };
      refunds = {
        list: async (q: { payment_intent: string }) => ({
          data: bank.refunds.filter(
            (r) => r.payment_intent === q.payment_intent,
          ),
        }),
        retrieve: async (id: string) => bank.refunds.find((r) => r.id === id),
        create: async (a: {
          payment_intent: string;
          amount: number;
          metadata: Record<string, string>;
        }) => {
          const given = bank.refunds
            .filter(
              (r) =>
                r.payment_intent === a.payment_intent && r.status !== "failed",
            )
            .reduce((s, r) => s + r.amount, 0);
          if (given + a.amount > (bank.paid.get(a.payment_intent) ?? 0)) {
            throw Object.assign(new Error("Refund is more than the charge"), {
              type: "StripeInvalidRequestError",
              statusCode: 400,
            });
          }
          const r = {
            id: `re_${++n}_${Math.random()}`,
            status: bank.answer,
            ...a,
          };
          bank.refunds.push(r);
          return r;
        },
      };
      transfers = {
        create: async (a: { amount: number }) => {
          bank.sent += a.amount;
          return { id: `tr_${++n}_${Math.random()}`, ...a };
        },
        list: async () => ({ data: [] }),
        createReversal: async (_: string, a: { amount: number }) => {
          bank.back += a.amount;
          return { id: `trr_${++n}_${Math.random()}`, ...a };
        },
        listReversals: async () => ({ data: [] }),
      };
    },
  };
});
vi.mock("../src/modules/notifications/user-notification.service", () => ({
  default: { create: vi.fn().mockResolvedValue({}) },
}));

const Sponsorship = (
  await import("../src/modules/payment/partnership-checkout.service")
).default;
const Allocation = (await import("../src/modules/payment/payout.service"))
  .default;
const { sendDueRefunds, sendRefund } =
  await import("../src/modules/refund/refund-outbox");

const { closeFailedRefund } =
  await import("../src/modules/refund/close-failed-refund");

describe("cancelling a sponsorship (api#956)", () => {
  const run = Math.random().toString(36).slice(2, 9);
  const users: string[] = [];
  const promotions: string[] = [];
  let sponsor = "";
  let host = "";
  let n = 0;

  beforeAll(async () => {
    const person = async (tag: string) => {
      const { id } = await prisma.user.create({
        data: {
          email: `sponsor-${tag}-${run}@example.com`,
          password: "pw",
          name: tag,
          stripeAccountId: `acct_${tag}_${run}`,
          stripePayoutsEnabled: true,
        },
      });
      users.push(id);
      return id;
    };
    sponsor = await person("sponsor");
    host = await person("host");
  });
  beforeEach(() => {
    bank.answer = "succeeded";
    bank.refunds.length = 0;
    bank.sent = 0;
    bank.back = 0;
  });
  afterAll(async () => {
    const mine = { in: users };
    const invoice = { payerId: mine };
    await prisma.payoutDeduction.deleteMany({ where: { providerId: mine } });
    await prisma.payout.deleteMany({ where: { providerId: mine } });
    await prisma.refund.deleteMany({ where: { payment: { invoice } } });
    await prisma.payment.deleteMany({ where: { invoice } });
    await prisma.voucherRedemption.deleteMany({ where: { userId: mine } });
    await prisma.invoiceItem.deleteMany({ where: { invoice } });
    await prisma.invoice.deleteMany({ where: invoice });
    await prisma.promotion.deleteMany({ where: { id: { in: promotions } } });
    await prisma.partnershipProposal.deleteMany({ where: { partnerId: mine } });
    await prisma.event.deleteMany({ where: { clientId: mine } });
    await prisma.user.deleteMany({ where: { id: mine } });
  });

  /** A paid sponsorship of 1,000, less a voucher of [off]. */
  const paid = async (off = 0) => {
    const at = new Date(Date.now() + 86_400_000 * (30 + ++n));
    const event = await prisma.event.create({
      data: {
        clientId: host,
        organizerId: host,
        name: `Sponsored ${run} ${n}`,
        description: "x",
        eventCategory: "corporate",
        guestCount: 10,
        totalAmount: 0,
        startAt: at,
        endAt: new Date(at.getTime() + 3_600_000),
      },
    });
    const proposal = await prisma.partnershipProposal.create({
      data: {
        partnerId: sponsor,
        targetEventId: event.id,
        partnershipType: "sponsorship",
        title: "Stage",
        description: "x",
        proposedAmount: 1000,
        status: "accepted",
      },
    });
    const intent = `pi_sponsor_${run}_${n}`;
    bank.paid.set(intent, (1000 - off) * 100);
    const invoice = await prisma.invoice.create({
      data: {
        payerId: sponsor,
        subtotalAmount: 1000,
        discountAmount: off,
        discountedSubtotal: 1000 - off,
        grossAmount: 1000 - off,
        currency: "PHP",
        status: "paid",
        items: {
          create: {
            amount: 1000,
            description: "sponsorship",
            sourceType: "sponsorship",
            sourceId: proposal.id,
          },
        },
        payments: {
          create: {
            amount: 1000 - off,
            method: "stripe",
            status: "paid",
            providerReference: intent,
            paidAt: new Date(),
          },
        },
      },
    });
    const promotion = await prisma.promotion.create({
      data: {
        name: `Sponsor ${run} ${n}`,
        discountType: "fixed",
        discountValue: off || 1,
        vouchers: { create: { code: `SP-${run}-${n}` } },
      },
      include: { vouchers: true },
    });
    promotions.push(promotion.id);
    await prisma.voucherRedemption.create({
      data: {
        voucherId: promotion.vouchers[0].id,
        userId: sponsor,
        invoiceId: invoice.id,
        discountAmount: off || 1,
      },
    });
    return { id: proposal.id, invoice: invoice.id, intent };
  };
  const acceptedProposalForEvent = async (
    eventStatus: "pending" | "ongoing" | "completed" | "cancelled",
    endAt: Date,
  ) => {
    const event = await prisma.event.create({
      data: {
        clientId: host,
        organizerId: host,
        name: `Unavailable sponsored event ${run} ${++n}`,
        description: "x",
        eventCategory: "corporate",
        guestCount: 10,
        totalAmount: 0,
        eventStatus,
        startAt: new Date(endAt.getTime() - 3_600_000),
        endAt,
      },
    });
    const proposal = await prisma.partnershipProposal.create({
      data: {
        partnerId: sponsor,
        targetEventId: event.id,
        partnershipType: "sponsorship",
        title: "Stage",
        description: "x",
        proposedAmount: 1000,
        status: "accepted",
      },
    });
    return proposal.id;
  };
  type Paid = Awaited<ReturnType<typeof paid>>;
  const cancel = (s: Paid) => Sponsorship.cancelSponsorship(s.id, sponsor);
  const allocate = (s: Paid) => Allocation.allocatePayouts(s.invoice);
  const state = async (s: Paid) => ({
    invoice: (await prisma.invoice.findUnique({ where: { id: s.invoice } }))!
      .status,
    vouchers: await prisma.voucherRedemption.count({
      where: { invoiceId: s.invoice },
    }),
    refunded:
      bank.refunds
        .filter((r) => r.payment_intent === s.intent && r.status !== "failed")
        .reduce((sum, r) => sum + r.amount, 0) / 100,
  });
  const done = { invoice: "refunded", vouchers: 0, refunded: 1000 };
  const makeDue = (s: Paid) =>
    prisma.refund.updateMany({
      where: { payment: { invoiceId: s.invoice }, status: "pending" },
      data: { nextAttemptAt: new Date(0) },
    });
  const rowOf = (s: Paid) =>
    prisma.refund.findFirstOrThrow({
      where: { payment: { invoiceId: s.invoice } },
    });

  it("refunds it, frees the voucher and takes the payout back", async () => {
    const s = await paid();
    await allocate(s);
    expect(bank.sent).toBeGreaterThan(0);
    await cancel(s);
    expect(await state(s)).toEqual(done);
    expect(bank.back).toBe(bank.sent);
  });

  it("refunds what was paid when a voucher made it cheaper", async () => {
    const s = await paid(200);
    await cancel(s);
    expect(await state(s)).toEqual({ ...done, refunded: 800 });
  });

  it("refunds what is left after an earlier refund", async () => {
    const s = await paid();
    const payment = await prisma.payment.findFirstOrThrow({
      where: { invoiceId: s.invoice },
    });
    await prisma.refund.create({
      data: { paymentId: payment.id, amount: 300, status: "succeeded" },
    });
    await prisma.payment.update({
      where: { id: payment.id },
      data: { status: "partially_refunded" },
    });
    await cancel(s);
    expect(await state(s)).toEqual({ ...done, refunded: 700 });
  });

  it("refunds once when it is cancelled several times at once", async () => {
    const s = await paid();
    await allocate(s);
    const all = await Promise.allSettled([cancel(s), cancel(s), cancel(s)]);
    expect(all.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await state(s)).toEqual(done);
    expect(bank.back).toBe(bank.sent);
  });

  it("is finished by the sweep after a stop right after it was recorded", async () => {
    const s = await paid();
    await allocate(s);
    const stop = vi
      .spyOn(await import("../src/modules/refund/refund-outbox"), "sendRefunds")
      .mockRejectedValueOnce(new Error("stopped"));
    await expect(cancel(s)).rejects.toThrow("stopped");
    expect(bank.refunds).toHaveLength(0);
    stop.mockRestore();
    await makeDue(s);
    // As an older version left them.
    await prisma.invoice.update({
      where: { id: s.invoice },
      data: { status: "partially_refunded" },
    });
    await sendDueRefunds();
    expect(await state(s)).toEqual(done);
    expect(bank.back).toBe(bank.sent);
  });

  it("follows a refund that ends later, and one that fails", async () => {
    const s = await paid();
    bank.answer = "pending";
    await cancel(s);
    expect((await state(s)).invoice).toBe("refunded");

    bank.refunds[0].status = "failed";
    await makeDue(s);
    await sendRefund((await rowOf(s)).id);
    expect((await rowOf(s)).status).toBe("failed");
    expect((await state(s)).invoice).toBe("paid");
    // Still cancelled: not again, and nobody is paid for it.
    await expect(cancel(s)).rejects.toThrow("already been refunded");
    await allocate(s);
    expect(bank.sent - bank.back).toBe(0);
  });

  // api#965
  it("takes nothing off the owner once its refund is rejected", async () => {
    const s = await paid();
    bank.answer = "failed";
    await cancel(s);
    const taken = { where: { sourceId: s.id } };
    expect(await prisma.payoutDeduction.count(taken)).toBe(1);
    await closeFailedRefund((await rowOf(s)).id, "Not owed");
    expect(await prisma.payoutDeduction.count(taken)).toBe(0);
  });

  it("pays nobody when the payout and the cancellation meet", async () => {
    for (let i = 0; i < 4; i++) {
      const s = await paid();
      await Promise.allSettled([allocate(s), cancel(s)]);
      expect(await state(s)).toEqual(done);
      const p = await prisma.payout.findFirst({
        where: { sourceType: PayoutSourceType.sponsorship, sourceId: s.id },
      });
      if (p)
        expect(p.failureReason ?? p.reversedAmount.toNumber()).toBeTruthy();
    }
    expect(bank.back).toBe(bank.sent);
  });

  it("can't be paid for again once it was cancelled", async () => {
    const s = await paid();
    await cancel(s);
    await expect(
      Sponsorship.createSponsorshipCheckout(s.id, sponsor),
    ).rejects.toMatchObject({ code: "SPONSORSHIP_CANCELLED" });
  });

  it("leaves another sponsorship's invoice and voucher alone", async () => {
    const other = await paid();
    await cancel(await paid());
    await sendDueRefunds();
    expect(await state(other)).toEqual({
      invoice: "paid",
      vouchers: 1,
      refunded: 0,
    });
  });

  it.each([
    ["cancelled", "cancelled", new Date(Date.now() + 86_400_000)],
    ["completed", "completed", new Date(Date.now() + 86_400_000)],
    ["ended", "ongoing", new Date(Date.now() - 3_600_000)],
  ] as const)(
    "does not start checkout for a %s event",
    async (_label, status, endAt) => {
      const proposalId = await acceptedProposalForEvent(status, endAt);

      await expect(
        Sponsorship.createSponsorshipCheckout(proposalId, sponsor),
      ).rejects.toMatchObject({ code: "SPONSORSHIP_EVENT_UNAVAILABLE" });
      expect(
        await prisma.invoice.count({
          where: { items: { some: { sourceId: proposalId } } },
        }),
      ).toBe(0);
    },
  );
});
