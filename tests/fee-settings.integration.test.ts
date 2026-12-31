import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import app from "../src/app";
import { signTestSession } from "./helpers/test-session";
import PricingSvc from "../src/modules/pricing/pricing.service";
import PlatformFeeConfigSvc from "../src/modules/platform-fee-config/platform-fee-config.service";
import { PLATFORM_FEE_PERCENT, PROCESSING_FEE_PERCENT } from "../src/config";

/** Every fee can be read and changed by an admin, each on its own. */
describe("the fee settings", () => {
  const run = Math.random().toString(36).slice(2, 8);
  let kept: { id: string; active: boolean; percentage: unknown }[] = [];
  let adminId = "";
  let admin = "";
  let citizen = "";

  const rateOf = async (key: string) =>
    (await PlatformFeeConfigSvc.settings()).find((s) => s.key === key)!;
  const set = (key: string, body: object, token = admin) =>
    request(app)
      .put(`/api/v1/admin/platform-fee-configs/settings/${key}`)
      .set("Authorization", `Bearer ${token}`)
      .send(body);
  const eventLine = async () =>
    (
      await PricingSvc.calculateEventBreakdownForLines(
        [{ kind: "service", category: "catering", unitPrice: 1000 }],
        10,
      )
    ).lines[0];

  beforeAll(async () => {
    // Only the default Event item rule, as a new database has.
    kept = await prisma.platformFeeConfig.findMany();
    await prisma.platformFeeConfig.updateMany({
      where: { NOT: { transactionType: "event_item" } },
      data: { active: false },
    });
    const user = await prisma.user.create({
      data: {
        email: `fees_${run}@test.com`,
        password: "pw",
        name: "Fees",
        systemRole: "admin",
      },
    });
    adminId = user.id;
    const as = (systemRole: string) =>
      signTestSession({ userId: adminId, email: user.email, systemRole });
    admin = as("admin");
    citizen = as("user");
  });

  afterAll(async () => {
    const ids = kept.map((r) => r.id);
    await prisma.platformFeeConfig.deleteMany({
      where: { id: { notIn: ids } },
    });
    for (const r of kept) {
      await prisma.platformFeeConfig.update({
        where: { id: r.id },
        data: { active: r.active, percentage: r.percentage as never },
      });
    }
    await prisma.auditLog.deleteMany({ where: { actorId: adminId } });
    await prisma.user.delete({ where: { id: adminId } });
  });

  it("shows today's rates when no admin changed them", async () => {
    expect((await rateOf("event_processing")).percentage).toBe(
      PROCESSING_FEE_PERCENT,
    );
    for (const key of ["venue", "asset", "service", "sponsorship"]) {
      expect(await rateOf(key)).toMatchObject({
        percentage: PLATFORM_FEE_PERCENT,
        rule: null,
      });
    }
    expect((await rateOf("event_item")).percentage).toBe(5);
    expect((await eventLine()).lineTotal).toBe(1180);
  });

  it("changes the processing fee, and nothing else", async () => {
    const res = await set("event_processing", { percentage: 0 });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      percentage: 0,
      defaultPercentage: PROCESSING_FEE_PERCENT,
    });
    expect(await eventLine()).toMatchObject({
      platformFee: 50,
      processingFee: 0,
      lineTotal: 1150,
    });
    expect((await rateOf("asset")).percentage).toBe(PLATFORM_FEE_PERCENT);
  });

  it("changes the fee of gear alone, on one rule however often it is set", async () => {
    await set("asset", { percentage: 11 });
    await set("asset", { percentage: 11.5 });
    const pct = async (transactionType: string) =>
      (
        await PricingSvc.resolvePricingRule({
          transactionType,
          category: "equipment",
        })
      )?.percentage?.toNumber();
    expect(await pct("asset")).toBe(11.5);
    expect(await pct("venue")).toBeUndefined();
    expect(
      await prisma.platformFeeConfig.count({
        where: { transactionType: "asset", active: true },
      }),
    ).toBe(1);
  });

  it("leaves a category's own fee above the general one", async () => {
    const rule = await PlatformFeeConfigSvc.create({
      name: `Catering ${run}`,
      transactionType: "event_item",
      category: "service",
      subcategory: "catering",
      percentage: 7,
    });
    await set("event_item", { percentage: 6 });
    expect((await eventLine()).platformFeePct).toBe(7);
    expect((await rateOf("event_item")).percentage).toBe(6);
    await PlatformFeeConfigSvc.remove(rule.id);
    expect((await eventLine()).platformFeePct).toBe(6);
  });

  it.each([{ percentage: 101 }, { percentage: -1 }, { percentage: "5" }, {}])(
    "refuses %j",
    async (body) => {
      expect((await set("venue", body)).status).toBe(400);
    },
  );

  it("refuses an unknown fee, and anyone who may not manage fees", async () => {
    expect((await set("nothing", { percentage: 5 })).status).toBe(400);
    expect((await set("venue", { percentage: 5 }, citizen)).status).toBe(403);
  });

  it("refuses a category on a fee with one rate", async () => {
    await expect(
      PlatformFeeConfigSvc.create({
        name: "x",
        transactionType: "asset",
        category: "other",
        percentage: 5,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
