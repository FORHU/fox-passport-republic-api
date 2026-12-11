import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { prisma } from "../src/utils/prisma";
import { createTestToken } from "./setup";
import app from "../src/app";

describe("administrative moderation decision audit events", () => {
  const run = Math.random().toString(36).slice(2, 9);
  let admin: { id: string; email: string };
  let ordinary: { id: string; email: string };
  let owner: { id: string; email: string };
  let approvedVenueId: string;
  let rejectedVenueId: string;
  const auth = (user: typeof admin, role: "admin" | "user") =>
    `Bearer ${createTestToken(user.id, user.email, [], role)}`;

  const makeVenue = (name: string) =>
    prisma.venue.create({
      data: {
        mayorId: owner.id,
        category: "indoor",
        name,
        description: "moderation audit fixture",
        capacity: 10,
        price: 1000,
        billingRate: "daily",
        address: "1 Test Street",
        city: "Manila",
        country: "Philippines",
        status: "pending",
      },
      select: { id: true },
    });

  beforeAll(async () => {
    const makeUser = (name: string, systemRole: "admin" | "user") =>
      prisma.user.create({
        data: {
          email: `moderation_${name}_${run}@test.com`,
          password: "pw",
          name,
          isEmailVerified: true,
          systemRole,
        },
        select: { id: true, email: true },
      });
    [admin, ordinary, owner] = await Promise.all([
      makeUser("admin", "admin"),
      makeUser("ordinary", "user"),
      makeUser("owner", "user"),
    ]);
    [approvedVenueId, rejectedVenueId] = (
      await Promise.all([
        makeVenue(`Audit approve ${run}`),
        makeVenue(`Audit reject ${run}`),
      ])
    ).map((row) => row.id);
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({
      where: { targetId: { in: [approvedVenueId, rejectedVenueId] } },
    });
    await prisma.venue.deleteMany({
      where: { id: { in: [approvedVenueId, rejectedVenueId] } },
    });
    await prisma.user.deleteMany({
      where: { id: { in: [admin.id, ordinary.id, owner.id] } },
    });
  });

  it("records successful approval and rejection with actor and state context", async () => {
    const approved = await request(app)
      .patch(`/api/v1/admin/venues/${approvedVenueId}/approve`)
      .set("Authorization", auth(admin, "admin"));
    expect(approved.status).toBe(200);

    const rejected = await request(app)
      .patch(`/api/v1/admin/venues/${rejectedVenueId}/reject`)
      .set("Authorization", auth(admin, "admin"))
      .send({ reason: "Incomplete listing details" });
    expect(rejected.status).toBe(200);

    const rows = await prisma.auditLog.findMany({
      where: { targetId: { in: [approvedVenueId, rejectedVenueId] } },
      orderBy: { targetId: "asc" },
    });
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actorId: admin.id,
          actorEmail: admin.email,
          action: "moderation.venue.approve",
          targetId: approvedVenueId,
          outcome: "allowed",
          metadata: expect.objectContaining({
            targetType: "venue",
            decision: "approve",
            previousStatus: "pending",
            newStatus: "available",
            actorRole: "admin",
          }),
        }),
        expect.objectContaining({
          actorId: admin.id,
          action: "moderation.venue.reject",
          targetId: rejectedVenueId,
          outcome: "allowed",
          metadata: expect.objectContaining({
            decision: "reject",
            previousStatus: "pending",
            newStatus: "archived",
          }),
        }),
      ]),
    );
    expect(
      await prisma.venue.findUniqueOrThrow({ where: { id: approvedVenueId } }),
    ).toMatchObject({ status: "available" });
    expect(
      await prisma.venue.findUniqueOrThrow({ where: { id: rejectedVenueId } }),
    ).toMatchObject({ status: "archived" });
  });

  it("does not let another account moderate or create a decision event", async () => {
    const response = await request(app)
      .patch(`/api/v1/admin/venues/${approvedVenueId}/approve`)
      .set("Authorization", auth(ordinary, "user"));
    expect(response.status).toBe(403);
    expect(
      await prisma.auditLog.count({
        where: {
          targetId: approvedVenueId,
          action: "moderation.venue.approve",
        },
      }),
    ).toBe(1);
  });
});
