import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import app from "../src/app";
import { prisma } from "../src/utils/prisma";
import AssetSvc from "../src/modules/asset/asset.service";
import MatchQuoteRepo from "../src/modules/match-request/match-quote.repository";
import { signTestSession } from "./helpers/test-session";

/**
 * A deleted gear listing is gone (api#683, audit DB-02): archived, hidden from
 * everyone but its owner and admins, not editable, and left out of the
 * lookups that build quotes, bids and promotions. Real Postgres.
 */
describe("a deleted gear listing", () => {
  const run = Math.random().toString(36).slice(2, 8);
  let owner = "";
  let deleted = "";
  let draft = "";
  let live = "";
  let reserved = "";

  const as = (userId: string, systemRole = "user") =>
    `Bearer ${signTestSession({ userId, systemRole, roleType: ["providerFoxer"] })}`;

  const makeAsset = async (
    name: string,
    status: "available" | "draft" | "reserved",
  ) =>
    (
      await prisma.asset.create({
        data: {
          ownerId: owner,
          category: "audio",
          name: `${name} ${run}`,
          description: "Speakers",
          price: 1000,
          billingRate: "daily",
          status,
        },
      })
    ).id;

  beforeAll(async () => {
    owner = (
      await prisma.user.create({
        data: {
          email: `deleted-gear-${run}@test.com`,
          username: `deleted_gear_${run}`,
          password: "pw",
          name: "Gear owner",
          roleType: ["providerFoxer"],
        },
      })
    ).id;
    deleted = await makeAsset("Deleted speakers", "available");
    draft = await makeAsset("Draft speakers", "draft");
    live = await makeAsset("Live speakers", "available");
    reserved = await makeAsset("Reserved speakers", "reserved");
    await AssetSvc.deleteAsset(deleted, owner);
  });

  afterAll(async () => {
    await prisma.asset.deleteMany({ where: { ownerId: owner } });
    await prisma.user.delete({ where: { id: owner } });
  });

  it("is archived as well as deleted", async () => {
    const row = await prisma.asset.findUnique({ where: { id: deleted } });
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.status).toBe("archived");
  });

  it("is 404 to the public and to other users", async () => {
    expect((await request(app).get(`/api/v1/asset/${deleted}`)).status).toBe(404);
    const other = await request(app)
      .get(`/api/v1/asset/${deleted}`)
      .set("Authorization", as("someone-else"));
    expect(other.status).toBe(404);
  });

  it("is still shown to its owner and to an admin", async () => {
    const mine = await request(app)
      .get(`/api/v1/asset/${deleted}`)
      .set("Authorization", as(owner));
    expect(mine.status).toBe(200);
    const admin = await request(app)
      .get(`/api/v1/asset/${deleted}`)
      .set("Authorization", as("an-admin", "admin"));
    expect(admin.status).toBe(200);
  });

  it("keeps an owner's draft visible to them only", async () => {
    expect((await request(app).get(`/api/v1/asset/${draft}`)).status).toBe(404);
    const mine = await request(app)
      .get(`/api/v1/asset/${draft}`)
      .set("Authorization", as(owner));
    expect(mine.status).toBe(200);
  });

  it("leaves live listings public", async () => {
    const res = await request(app).get(`/api/v1/asset/${live}`);
    expect(res.status).toBe(200);
    expect(res.body.asset.id).toBe(live);
    // Reserved gear is still offered.
    expect((await request(app).get(`/api/v1/asset/${reserved}`)).status).toBe(200);
  });

  it("can't be edited", async () => {
    await expect(
      AssetSvc.updateAsset(deleted, owner, { name: "Back again" }),
    ).rejects.toThrow("Asset not found");
  });

  it("is left out of the owner's listings for a quote", async () => {
    const { assets } = await MatchQuoteRepo.findOwnListings(owner, [], [
      deleted,
      live,
    ]);
    expect(assets.map((a) => a.id)).toEqual([live]);
  });
});
