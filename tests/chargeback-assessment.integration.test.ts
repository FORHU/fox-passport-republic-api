import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { prisma } from "../src/utils/prisma";
import { deleteAgreements } from "./helpers/agreement-cleanup";
import { only } from "./helpers/cleanup";
import Ctrl from "../src/modules/payment/chargeback-assessment.controller";

/** Who was responsible for a chargeback (api#1003, D13). Real database. */
const run = Math.random().toString(36).slice(2, 9);
const ids: Record<string, string> = {};
const text = {
  reason: "The gear never arrived at the venue.",
  evidence: "Delivery chat of Dec 20 and the client's photos.",
};

const call = async (
  handler: (req: Request, res: Response) => Promise<unknown>,
  as: string,
  id: string,
  body: object = {},
) => {
  const out = { status: 0, body: {} as any };
  const res = {
    status: (s: number) => ((out.status = s), res),
    json: (b: unknown) => ((out.body = b), res),
  };
  const user = { userId: ids[as], email: `${as}@example.com` };
  await handler({ params: { id }, body, user } as never, res as never);
  return out;
};
const assess = (as: string, id: string, body: object) =>
  call(Ctrl.assess, as, id, { ...text, ...body });

beforeAll(async () => {
  for (const tag of ["admin", "client", "owner", "stranger"]) {
    const { id } = await prisma.user.create({
      data: {
        email: `cb-${tag}-${run}@example.com`,
        password: "pw",
        name: tag,
      },
    });
    ids[tag] = id;
  }
  const asset = await prisma.asset.create({
    data: {
      ownerId: ids.owner,
      name: `CB ${run}`,
      description: "x",
      price: 1000,
      billingRate: "daily",
      category: "led_screens",
      quantity: 1,
    },
  });
  ids.asset = asset.id;
  const booking = await prisma.assetBooking.create({
    data: {
      assetId: asset.id,
      userId: ids.client,
      startDate: new Date("2026-12-01"),
      endDate: new Date("2026-12-02"),
      totalAmount: 1000,
      paymentStatus: "paid",
      status: "completed",
    },
  });
  ids.booking = booking.id;
  const payment = await prisma.payment.create({
    data: {
      assetBookingId: booking.id,
      amount: 1000,
      method: "stripe",
      status: "paid",
    },
  });
  ids.payment = payment.id;
  for (const [tag, paymentId] of [
    ["matched", payment.id],
    ["unmatched", null],
  ] as const) {
    const { id } = await prisma.paymentDispute.create({
      data: {
        stripeDisputeId: `dp_${tag}_${run}`,
        stripeChargeId: `ch_${run}`,
        paymentId,
        amount: 1000,
        currency: "php",
        reason: "product_not_received",
        status: "lost",
      },
    });
    ids[tag] = id;
  }
});

afterAll(async () => {
  await prisma.chargebackAssessment.deleteMany({
    where: { disputeId: only(ids.matched, ids.unmatched, ids.event) },
  });
  await deleteAgreements([ids.owner], [ids.admin]);
  await prisma.paymentDispute.deleteMany({ where: { id: only(ids.event) } });
  await prisma.payment.deleteMany({ where: { invoiceId: only(ids.invoice) } });
  await prisma.invoice.deleteMany({ where: { id: only(ids.invoice) } });
  await prisma.eventAssetTransaction.deleteMany({
    where: { eventId: only(ids.party) },
  });
  await prisma.booking.deleteMany({ where: { eventId: only(ids.party) } });
  await prisma.event.deleteMany({ where: { id: only(ids.party) } });
  const disputeId = only(ids.matched, ids.unmatched);
  await prisma.chargebackAssessment.deleteMany({ where: { disputeId } });
  await prisma.paymentDispute.deleteMany({ where: { id: disputeId } });
  await prisma.payment.deleteMany({ where: { id: only(ids.payment) } });
  await prisma.payout.deleteMany({ where: { providerId: only(ids.owner) } });
  await prisma.assetBooking.deleteMany({ where: { id: only(ids.booking) } });
  await prisma.asset.deleteMany({ where: { id: only(ids.asset) } });
  await prisma.user.deleteMany({
    where: { id: only(ids.admin, ids.client, ids.owner, ids.stranger) },
  });
});

describe("chargeback assessments", () => {
  it("keeps every one, newest first, audited, and moves no money", async () => {
    const first = await assess("admin", ids.matched, {
      responsible: "undetermined",
    });
    expect(first.status).toBe(201);
    const second = await assess("admin", ids.matched, {
      responsible: "provider",
      providerId: ids.owner,
    });
    expect(second.body.data).toMatchObject({
      responsible: "provider",
      providerId: ids.owner,
      agreementId: null,
      assessedById: ids.admin,
      ...text,
    });

    const { body } = await call(Ctrl.list, "admin", ids.matched);
    expect(body.data.providers).toEqual([
      { id: ids.owner, name: "owner", agreements: [] },
    ]);
    expect(body.data.assessments.map((a: { id: string }) => a.id)).toEqual([
      second.body.data.id,
      first.body.data.id,
    ]);
    expect(
      await prisma.auditLog.count({
        where: { action: "payment.chargeback.assess", targetId: ids.matched },
      }),
    ).toBe(2);
    expect(
      await prisma.payout.count({ where: { providerId: ids.owner } }),
    ).toBe(0);
    expect(
      await prisma.refund.count({ where: { assetBookingId: ids.booking } }),
    ).toBe(0);
  });

  it.each(["client", "owner"])("isn't for the %s to decide", async (who) => {
    const { status, body } = await assess(who, ids.matched, {
      responsible: "platform",
    });
    expect(status).toBe(403);
    expect(body.code).toBe("OWN_PAYMENT");
  });

  it("names a provider only when it was paid from this payment", async () => {
    const as = (id: string, providerId?: string) =>
      assess("admin", id, { responsible: "provider", providerId });
    expect((await as(ids.matched, ids.stranger)).status).toBe(400);
    expect((await as(ids.matched)).status).toBe(400);
    // Nobody is known to be paid from a payment that wasn't found.
    expect((await as(ids.unmatched, ids.owner)).status).toBe(400);
    expect(
      (await assess("admin", ids.unmatched, { responsible: "platform" }))
        .status,
    ).toBe(201);
  });

  it("refuses an agreement the provider didn't sign, and one with no provider", async () => {
    const agreementId = crypto.randomUUID();
    expect(
      (
        await assess("admin", ids.matched, {
          responsible: "provider",
          providerId: ids.owner,
          agreementId,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await assess("admin", ids.matched, {
          responsible: "platform",
          agreementId,
        })
      ).status,
    ).toBe(400);
  });

  it("takes a signed agreement of that provider, and only a signed one", async () => {
    const template = await prisma.agreementTemplate.upsert({
      where: { role: "providerFoxer" },
      create: { role: "providerFoxer" },
      update: {},
    });
    const version = await prisma.agreementTemplateVersion.create({
      data: {
        templateId: template.id,
        version: 1_000_000 + Math.floor(Math.random() * 1_000_000),
        title: "Test",
        clauses: [],
        termsDefinition: [],
        createdById: ids.admin,
      },
    });
    const { id: agreementId } = await prisma.agreement.create({
      data: {
        userId: ids.owner,
        role: "providerFoxer",
        templateVersionId: version.id,
        terms: {},
        effectiveAt: new Date(),
        createdById: ids.admin,
      },
    });
    const named = () =>
      assess("admin", ids.matched, {
        responsible: "provider",
        providerId: ids.owner,
        agreementId,
      });
    expect((await named()).status).toBe(400);
    // Triggers allow this only through both signatures: off for this test row.
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
      await tx.agreement.update({
        where: { id: agreementId },
        data: {
          status: "active",
          contentHash: "x",
          partyName: "owner",
          signBy: new Date(),
        },
      });
    });
    const { status, body } = await named();
    expect(status).toBe(201);
    expect(body.data.agreementId).toBe(agreementId);
    const listed = await call(Ctrl.list, "admin", ids.matched);
    expect(listed.body.data.providers[0].agreements).toMatchObject([
      { id: agreementId, role: "providerFoxer" },
    ]);
  });

  it("knows everyone paid from an event's payment", async () => {
    const { id: eventId } = await prisma.event.create({
      data: {
        clientId: ids.client,
        organizerId: ids.stranger,
        name: `CB ${run}`,
        description: "x",
        eventCategory: "corporate",
        guestCount: 1,
        totalAmount: 1000,
        hostMarkupAmount: 0,
        commissionPct: 0,
        startAt: new Date("2026-12-01"),
        endAt: new Date("2026-12-02"),
      },
    });
    ids.party = eventId;
    const line = await prisma.eventAssetTransaction.create({
      data: {
        eventId,
        providerId: ids.owner,
        assetId: ids.asset,
        agreedPrice: 800,
        status: "approved",
      } as never,
    });
    const invoice = await prisma.invoice.create({
      data: {
        payerId: ids.client,
        subtotalAmount: 800,
        grossAmount: 800,
        status: "paid",
        items: {
          create: {
            sourceType: "event_asset_transaction",
            sourceId: line.id,
            description: "Gear",
            amount: 800,
          },
        },
        payments: { create: { amount: 800, method: "stripe", status: "paid" } },
      },
      include: { payments: true },
    });
    ids.invoice = invoice.id;
    const dispute = await prisma.paymentDispute.create({
      data: {
        stripeDisputeId: `dp_event_${run}`,
        stripeChargeId: `ch_event_${run}`,
        paymentId: invoice.payments[0].id,
        amount: 800,
        currency: "php",
        reason: "general",
        status: "needs_response",
      },
    });
    ids.event = dispute.id;
    const { body } = await call(Ctrl.list, "admin", dispute.id);
    expect(body.data.providers.map((p: { id: string }) => p.id).sort()).toEqual(
      [ids.stranger, ids.owner].sort(),
    );
    const platform = { responsible: "platform" };
    expect((await assess("stranger", dispute.id, platform)).status).toBe(403);
    expect((await assess("admin", dispute.id, platform)).status).toBe(201);
  });

  it("knows every provider when the invoice is for the whole booking", async () => {
    const booking = await prisma.booking.create({
      data: {
        eventId: ids.party,
        userId: ids.client,
        startAt: new Date("2026-12-01"),
        endAt: new Date("2026-12-02"),
        guestCount: 1,
        totalAmount: 800,
        status: "completed",
      },
    });
    await prisma.eventAssetTransaction.updateMany({
      where: { eventId: ids.party },
      data: { bookingId: booking.id },
    });
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: ids.invoice },
      data: { sourceType: "booking", sourceId: booking.id },
    });
    const { body } = await call(Ctrl.list, "admin", ids.event);
    expect(body.data.providers.map((p: { id: string }) => p.id).sort()).toEqual(
      [ids.stranger, ids.owner].sort(),
    );
    const own = await assess("owner", ids.event, { responsible: "client" });
    expect(own.status).toBe(403);
  });

  it("needs a reason and evidence, and a chargeback that exists", async () => {
    const body = { responsible: "platform" };
    for (const missing of [{ reason: " " }, { evidence: "" }]) {
      expect(
        (await assess("admin", ids.matched, { ...body, ...missing })).status,
      ).toBe(400);
    }
    expect((await assess("admin", crypto.randomUUID(), body)).status).toBe(404);
  });
});
