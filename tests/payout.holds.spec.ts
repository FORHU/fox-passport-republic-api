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
import { PayoutSourceType } from "@prisma/client";
import { prisma } from "../src/utils/prisma";
import { only } from "./helpers/cleanup";
import { signTestSession } from "./helpers/test-session";

/**
 * Admin payout holds (api#609) against a real database, Stripe mocked:
 *
 * - a held payout is never sent, and its row isn't written to at all;
 * - an account hold stops that account's existing and new payouts;
 * - a hold can't stop a transfer already under way;
 * - releasing sends each payout once, even when released twice or raced by a
 *   retry, and a payout still covered by another hold stays put;
 * - holds are audited, admins only (not queue secretaries), and the payee
 *   sees "on hold" but never why;
 * - a revenue-share payout that isn't held is paid as before.
 *
 * Deletes only what it creates.
 */

const stripeMock = vi.hoisted(() => ({
  transfersCreate: vi.fn(),
  transfersList: vi.fn(),
}));
vi.mock(
  "../src/modules/payout/payout-eligibility.repository",
  () => import("./helpers/payout-eligible"),
);
vi.mock("stripe", () => ({
  default: class {
    transfers = {
      create: stripeMock.transfersCreate,
      list: stripeMock.transfersList,
      createReversal: vi.fn(),
    };
    paymentIntents = { retrieve: vi.fn(), cancel: vi.fn() };
    webhooks = { constructEvent: vi.fn() };
  },
}));

const app = (await import("../src/app")).default;
const PayoutSvc = (await import("../src/modules/payout/payout.service"))
  .default;

describe("Payout holds (api#609)", () => {
  const runId = Math.random().toString(36).substring(7);
  const userIds: string[] = [];
  let admin = "";
  let secretary = "";
  let payee = "";
  let other = "";
  const REASON = `Chargeback pattern under review ${runId}`;

  const token = (userId: string, systemRole: string) =>
    signTestSession({
      userId,
      email: `hold-${systemRole}-${runId}@example.com`,
      systemRole,
    });
  const asAdmin = () => token(admin, "admin");

  const newPayout = (
    providerId: string,
    sourceType: PayoutSourceType = PayoutSourceType.sponsorship,
  ) =>
    prisma.payout.create({
      data: {
        providerId,
        sourceType,
        sourceId: `src_${runId}_${Math.random().toString(36).slice(2)}`,
        allocationAmount: 1000,
        payoutAmount: 1000,
        autoSend: true,
      },
    });

  const row = (id: string) =>
    prisma.payout.findUniqueOrThrow({ where: { id } });

  const post = (path: string, body: object = {}, as = asAdmin()) =>
    request(app)
      .post(`/api/v1/admin${path}`)
      .set("Authorization", `Bearer ${as}`)
      .send(body);

  beforeAll(async () => {
    const user = async (key: string, extra: Record<string, unknown> = {}) => {
      const u = await prisma.user.create({
        data: {
          email: `hold-${key}-${runId}@example.com`,
          name: `Hold ${key}`,
          password: "pw",
          ...extra,
        },
      });
      userIds.push(u.id);
      return u.id;
    };
    const payable = (acct: string) => ({
      paymentAccount: {
        create: { stripeAccountId: acct, stripePayoutsEnabled: true },
      },
    });
    payee = await user("payee", payable(`acct_payee_${runId}`));
    other = await user("other", payable(`acct_other_${runId}`));
    admin = await user("admin", { systemRole: "admin" });
    secretary = await user("secretary", { systemRole: "admin_secretary" });
  });

  afterAll(async () => {
    await prisma.payoutHold.deleteMany({
      where: {
        OR: [
          { userId: only(...userIds) },
          { placedById: only(...userIds) },
          { payout: { providerId: only(...userIds) } },
        ],
      },
    });
    await prisma.auditLog.deleteMany({
      where: { actorId: only(admin, secretary) },
    });
    await prisma.payout.deleteMany({
      where: { providerId: only(...userIds) },
    });
    await prisma.user.deleteMany({ where: { id: only(...userIds) } });
  });

  beforeEach(async () => {
    stripeMock.transfersCreate.mockReset();
    stripeMock.transfersList.mockReset();
    stripeMock.transfersCreate.mockImplementation(async () => ({
      id: `tr_${Math.random().toString(36).slice(2)}`,
    }));
    stripeMock.transfersList.mockResolvedValue({ data: [] });
    // Each test starts with nothing held for these people.
    await prisma.payoutHold.updateMany({
      where: {
        releasedAt: null,
        OR: [
          { userId: only(payee, other) },
          { payout: { providerId: only(payee, other) } },
        ],
      },
      data: { releasedAt: new Date(), releasedById: admin },
    });
  });

  it("never sends a held payout, and never writes to its row", async () => {
    const payout = await newPayout(payee);
    const before = await row(payout.id);

    const res = await post(`/payouts/${payout.id}/hold`, { reason: REASON });
    expect(res.status).toBe(201);

    await PayoutSvc.fireTransfer(payout.id, { paymentReference: "pi_x" });

    expect(stripeMock.transfersCreate).not.toHaveBeenCalled();
    expect(await row(payout.id)).toEqual(before);
  });

  it("stops an account's existing and new payouts", async () => {
    const existing = await newPayout(payee);
    expect(
      (await post(`/users/${payee}/payout-hold`, { reason: REASON })).status,
    ).toBe(201);
    const later = await newPayout(payee);

    await PayoutSvc.fireTransfer(existing.id);
    await PayoutSvc.fireTransfer(later.id);

    expect(stripeMock.transfersCreate).not.toHaveBeenCalled();
    expect((await row(existing.id)).status).toBe("pending");
    expect((await row(later.id)).status).toBe("pending");
  });

  it("can't stop a transfer already under way", async () => {
    const payout = await newPayout(payee);
    // The hold lands while Stripe is already sending.
    stripeMock.transfersCreate.mockImplementationOnce(async () => {
      await prisma.payoutHold.create({
        data: { payoutId: payout.id, reason: REASON, placedById: admin },
      });
      return { id: "tr_under_way" };
    });

    await PayoutSvc.fireTransfer(payout.id);

    expect(stripeMock.transfersCreate).toHaveBeenCalledTimes(1);
    const after = await row(payout.id);
    expect(after.status).toBe("paid");
    expect(after.providerReference).toBe("tr_under_way");
  });

  it("refuses to hold a payout already sent", async () => {
    const payout = await newPayout(payee);
    await PayoutSvc.fireTransfer(payout.id);
    expect((await row(payout.id)).status).toBe("paid");

    const res = await post(`/payouts/${payout.id}/hold`, { reason: REASON });
    expect(res.status).toBe(409);
    expect(res.body.code ?? res.body.reason ?? res.body.message).toBeTruthy();
  });

  it("releases once and sends once, even released twice or raced by a retry", async () => {
    const payout = await newPayout(payee);
    await post(`/payouts/${payout.id}/hold`, { reason: REASON });
    await PayoutSvc.fireTransfer(payout.id);
    expect(stripeMock.transfersCreate).not.toHaveBeenCalled();

    const [first, retry] = await Promise.all([
      post(`/payouts/${payout.id}/hold/release`, { note: "Cleared" }),
      PayoutSvc.fireTransfer(payout.id),
    ]);
    expect(first.status).toBe(200);
    const second = await post(`/payouts/${payout.id}/hold/release`);
    expect(second.status).toBe(409);
    await PayoutSvc.fireTransfer(payout.id);

    expect(stripeMock.transfersCreate).toHaveBeenCalledTimes(1);
    expect(retry).toBeUndefined();
    expect((await row(payout.id)).status).toBe("paid");
  });

  it("keeps a payout held while its account is still held", async () => {
    const payout = await newPayout(other);
    await post(`/payouts/${payout.id}/hold`, { reason: REASON });
    await post(`/users/${other}/payout-hold`, { reason: REASON });

    const released = await post(`/payouts/${payout.id}/hold/release`);
    expect(released.status).toBe(200);
    expect(released.body.data.payoutsResumed).toBe(0);
    expect(stripeMock.transfersCreate).not.toHaveBeenCalled();

    const account = await post(`/users/${other}/payout-hold/release`);
    expect(account.status).toBe(200);
    expect(account.body.data.payoutsResumed).toBe(1);
    expect(stripeMock.transfersCreate).toHaveBeenCalledTimes(1);
  });

  it("allows one active hold per payout and per account", async () => {
    const payout = await newPayout(payee);
    expect(
      (await post(`/payouts/${payout.id}/hold`, { reason: REASON })).status,
    ).toBe(201);
    expect(
      (await post(`/payouts/${payout.id}/hold`, { reason: REASON })).status,
    ).toBe(409);
    expect(
      (await post(`/users/${payee}/payout-hold`, { reason: REASON })).status,
    ).toBe(201);
    expect(
      (await post(`/users/${payee}/payout-hold`, { reason: REASON })).status,
    ).toBe(409);
  });

  it("refuses an admin retry of a held payout", async () => {
    const payout = await newPayout(payee);
    await post(`/payouts/${payout.id}/hold`, { reason: REASON });

    const res = await post(`/payouts/${payout.id}/retry`);
    expect(res.status).toBe(409);
    expect(stripeMock.transfersCreate).not.toHaveBeenCalled();
  });

  it("audits placing and releasing: who, what, why, when", async () => {
    const payout = await newPayout(payee);
    const since = new Date(Date.now() - 1000);
    await post(`/payouts/${payout.id}/hold`, { reason: REASON });
    await post(`/payouts/${payout.id}/hold/release`, { note: "Cleared" });

    const entries = await prisma.auditLog.findMany({
      where: {
        actorId: admin,
        action: { in: ["payout.hold.place", "payout.hold.release"] },
        createdAt: { gte: since },
      },
      orderBy: { createdAt: "asc" },
    });
    const forPayout = entries.filter(
      (e) => (e.metadata as { payoutId?: string }).payoutId === payout.id,
    );
    expect(forPayout.map((e) => [e.action, e.outcome, e.targetId])).toEqual([
      ["payout.hold.place", "allowed", payee],
      ["payout.hold.release", "allowed", payee],
    ]);
    expect(forPayout[0].metadata).toMatchObject({
      scope: "payout",
      reason: REASON,
    });
    expect(forPayout[1].metadata).toMatchObject({ note: "Cleared" });
    expect(forPayout[0].createdAt).toBeInstanceOf(Date);
  });

  it("is for admins only, not queue secretaries or anyone else", async () => {
    const payout = await newPayout(payee);
    for (const as of [
      token(secretary, "admin_secretary"),
      token(payee, "user"),
    ]) {
      expect(
        (await post(`/payouts/${payout.id}/hold`, { reason: REASON }, as))
          .status,
      ).toBe(403);
      expect(
        (await post(`/users/${payee}/payout-hold`, { reason: REASON }, as))
          .status,
      ).toBe(403);
      expect(
        (await post(`/payouts/${payout.id}/hold/release`, {}, as)).status,
      ).toBe(403);
      const list = await request(app)
        .get("/api/v1/admin/payout-holds")
        .set("Authorization", `Bearer ${as}`);
      expect(list.status).toBe(403);
    }
    expect(
      await prisma.payoutHold.count({ where: { payoutId: payout.id } }),
    ).toBe(0);
  });

  it("asks for a reason", async () => {
    const payout = await newPayout(payee);
    expect((await post(`/payouts/${payout.id}/hold`, {})).status).toBe(400);
  });

  it("shows the payee 'on hold', never why", async () => {
    const held = await newPayout(payee);
    const free = await newPayout(payee);
    await post(`/payouts/${held.id}/hold`, { reason: REASON });

    const res = await request(app)
      .get("/api/v1/payouts/me")
      .set("Authorization", `Bearer ${token(payee, "user")}`);
    expect(res.status).toBe(200);
    const byId = new Map(
      (res.body.data as { id: string; onHold: boolean }[]).map((p) => [
        p.id,
        p.onHold,
      ]),
    );
    expect(byId.get(held.id)).toBe(true);
    expect(byId.get(free.id)).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(REASON);
  });

  it("pays a revenue-share payout that isn't held, as before", async () => {
    const payout = await newPayout(
      other,
      PayoutSourceType.investor_revenue_share,
    );
    const before = await row(payout.id);
    await PayoutSvc.fireTransfer(payout.id);

    expect(stripeMock.transfersCreate).toHaveBeenCalledTimes(1);
    const after = await row(payout.id);
    expect(after.status).toBe("paid");
    expect(after.payoutAmount.toString()).toBe(before.payoutAmount.toString());
    expect(after.allocationAmount.toString()).toBe(
      before.allocationAmount.toString(),
    );
  });

  it("leaves amounts unchanged through hold and release", async () => {
    const payout = await newPayout(payee);
    const before = await row(payout.id);
    await post(`/payouts/${payout.id}/hold`, { reason: REASON });
    expect(await row(payout.id)).toEqual(before);
    await post(`/payouts/${payout.id}/hold/release`);
    const after = await row(payout.id);
    for (const k of [
      "allocationAmount",
      "platformFeeAmount",
      "gatewayFeeAmount",
      "payoutAmount",
    ] as const) {
      expect(after[k].toString()).toBe(before[k].toString());
    }
  });
});
